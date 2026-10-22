import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { X509Certificate, createHash, createPublicKey, generateKeyPairSync, sign, type KeyObject } from "node:crypto"
import { connect as tlsConnect, type TLSSocket } from "node:tls"
import { createServer, connect as netConnect } from "node:net"
import { once } from "node:events"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import type { ServerType } from "@hono/node-server"
import { canonicalSha256HexLoose, encodeFrame, FrameParser } from "@clara/pipe"
import type { PipeFrame } from "@clara/pipe"

/**
 * M3 gate — the pipe over real TLS: a REAL server on a random port, a real
 * TLS client that PINNED the box's public key (as the phone will, from the
 * QR), then the full flow: hello → auth (PIN pairing) → sync (checksum
 * verified) → write (todo) → chat.send → stream → revoke → re-pair.
 *
 * The frame codec is the frozen @clara/pipe implementation; the wire is real
 * TLS on a real port — this is the same protocol the Android app speaks.
 */

let claraDir: string
let server: ServerType
let baseURL = ""
let cookie = ""
let pipePort: number
let boxPubkey: string

interface CapturedChatRequest {
	messages: { role?: string; name?: string; content?: unknown }[]
	temperature?: number
}

const llmRequests: CapturedChatRequest[] = []

// The phone's identity for this test (fresh Ed25519, like a new app install).
let phonePubkey: string
let phonePrivateKey: KeyObject
const phoneLabel = "test-phone"

interface PipeClient {
	socket: TLSSocket
	send(frame: Omit<PipeFrame, "seq">): void
	/** Next request response or chat/file stream frame. */
	next(): Promise<PipeFrame>
	/** Next unsolicited Core event, independently multiplexed from responses. */
	nextEvent(): Promise<PipeFrame>
	close(): void
}

let client: PipeClient | null = null
const openedClients = new Set<PipeClient>()

async function unusedTcpPort(): Promise<number> {
	const server = createServer()
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject)
		server.listen(0, "127.0.0.1", () => resolve())
	})
	const address = server.address()
	if (!address || typeof address === "string") throw new Error("Could not allocate TCP port")
	const port = address.port
	await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())))
	return port
}

// Wire delta shapes (SPEC §6) — typed for assertions.
interface LogDelta {
	kind: "log"
	added: Record<string, unknown>[]
	deleted: number[]
	cursor: { id: number; del: number; upd?: number }
}
interface StateDelta {
	kind: "state"
	version: string
	snapshot?: Record<string, unknown>[]
}
type Delta = LogDelta | StateDelta
interface SyncRes {
	entities: Record<string, Delta>
	batchSha256: string
	truncated?: boolean
}
interface AckRef {
	id?: number
	sessionId?: string
	runId?: string
	userMessageId?: number
	assistantMessageId?: number
}
interface WriteAck {
	ok: boolean
	ref?: AckRef
	error?: string
	retryable?: boolean
}

const releaseBlockedChats: (() => void)[] = []

function finishBlockedChat(): void {
	for (const release of releaseBlockedChats.splice(0)) release()
}

async function api(path: string, init?: RequestInit): Promise<Response> {
	return fetch(`${baseURL}${path}`, {
		...init,
		headers: { "content-type": "application/json", cookie, ...(init?.headers ?? {}) },
	})
}

async function json<T>(response: Response): Promise<T> {
	return (await response.json()) as T
}

function openClient(): Promise<PipeClient> {
	return new Promise((resolve, reject) => {
		const socket = tlsConnect({ host: "127.0.0.1", port: pipePort, rejectUnauthorized: false }, () => {
			// Pinning: the P-256 leaf MUST be issued by the pinned Ed25519
			// identity (QR), and the chain must carry the identity cert.
			const leafCert = socket.getPeerCertificate()
			if (!leafCert?.valid_to || !leafCert.raw) return reject(new Error("no peer certificate"))
			const leaf = new X509Certificate(leafCert.raw)
			const pinnedSpki = Buffer.concat([
				Buffer.from("302a300506032b6570032100", "hex"),
				Buffer.from(boxPubkey, "base64"),
			])
			const pinnedKey = createPublicKey({ key: pinnedSpki, format: "der", type: "spki" })
			let issuedByIdentity = false
			try {
				leaf.verify(pinnedKey)
				issuedByIdentity = true
			} catch {
				// not issued by the pinned identity
			}
			// The repo's @types/node predates the deep-certificate typing; the
			// runtime shape of getPeerCertificate(true) is { raw, issuerCertificate? }
			// walked to the end of the served chain.
			interface ChainCert {
				raw?: Buffer
				issuerCertificate?: ChainCert
			}
			// SAFETY: mirrors the runtime deep-certificate shape above.
			const deep = socket.getPeerCertificate(true) as unknown as ChainCert | false
			const chain: ChainCert[] = []
			let node: ChainCert | false | undefined = deep
			let hops = 0
			// Hop cap: a self-signed root links its issuerCertificate to ITSELF,
			// so an unbounded walk would loop forever.
			while (node && hops < 10) {
				chain.push(node)
				node = node.issuerCertificate
				hops += 1
			}
			const chainHasIdentity = chain.some((c) => {
				if (!c?.raw) return false
				const spki = new X509Certificate(c.raw).publicKey.export({ type: "spki", format: "der" }) as Buffer
				return spki.equals(pinnedSpki)
			})
			if (!issuedByIdentity || !chainHasIdentity) {
				return reject(new Error("certificate chain is not issued by the pinned identity"))
			}
			resolve(makeClient(socket))
		})
		socket.on("error", reject)
	})
}

function makeClient(socket: TLSSocket): PipeClient {
	const parser = new FrameParser()
	let seq = 0
	const queue: PipeFrame[] = []
	const waiters: ((frame: PipeFrame) => void)[] = []
	const eventQueue: PipeFrame[] = []
	const eventWaiters: ((frame: PipeFrame) => void)[] = []
	socket.on("data", (chunk: Buffer) => {
		try {
			for (const frame of parser.feed(new Uint8Array(chunk))) {
				if (frame.t === "event.push") {
					if (eventWaiters.length > 0) eventWaiters.shift()!(frame)
					else eventQueue.push(frame)
				} else if (waiters.length > 0) waiters.shift()!(frame)
				else queue.push(frame)
			}
		} catch {
			// Fatal frame error: connection drops.
		}
	})
	return {
		socket,
		send(frame) {
			seq += 1
			// SAFETY: frame always carries `t` at every call site; encodeFrame re-validates.
			socket.write(encodeFrame({ ...frame, seq } as PipeFrame))
		},
		next() {
			if (queue.length > 0) return Promise.resolve(queue.shift()!)
			return new Promise<PipeFrame>((resolve) => waiters.push(resolve))
		},
		nextEvent() {
			if (eventQueue.length > 0) return Promise.resolve(eventQueue.shift()!)
			return new Promise<PipeFrame>((resolve) => eventWaiters.push(resolve))
		},
		close() {
			socket.end()
		},
	}
}

async function handshakeAndPair(label = phoneLabel): Promise<void> {
	client?.close()
	client = await openClient()
	openedClients.add(client)
	client.send({ t: "hello", role: "phone", client: { name: label, version: "0.0.1" } })
	const helloAck = await client.next()
	expect(helloAck.t).toBe("hello.ack")

	client.send({
		t: "auth",
		phonePubkey,
		signature: authSignature(String(helloAck.authChallenge), phonePubkey, phonePrivateKey),
		user: "user-1",
		pin: "0000",
		label,
	})
	// Deliberately pipeline a post-auth verb. The box must serialize input so
	// the asynchronous PIN check finishes before this sync is dispatched.
	client.send({ t: "sync.req", cursors: {} })
	const authAck = await client.next()
	expect(authAck.t).toBe("auth.ack")
	expect(authAck.user).toBe("user-1")
	const pipelinedSync = await client.next()
	expect(pipelinedSync.t).toBe("sync.res")
}

function authSignature(challenge: string, pubkey: string, privateKey: KeyObject): string {
	return sign(null, Buffer.from(`clara-pipe-auth-v1\n${challenge}\n${pubkey}`, "utf8"), privateKey).toString("base64")
}

async function sync(
	cursors: Record<string, unknown> = {},
	batchCap?: number,
	messageHistory?: "all" | "on-demand",
): Promise<SyncRes> {
	client!.send({
		t: "sync.req",
		cursors,
		...(batchCap === undefined ? {} : { batchCap }),
		...(messageHistory === undefined ? {} : { messageHistory }),
	})
	const res = await client!.next()
	expect(res.t).toBe("sync.res")
	// SAFETY: the server's sync.res matches SyncRes; the checksum check below is the real guard.
	const out = res as unknown as SyncRes
	// The client's job: verify the checksum BEFORE trusting the entities.
	expect(out.batchSha256).toBe(await canonicalSha256HexLoose(out.entities))
	return out
}

async function write(op: string, payload: Record<string, unknown>, idemKey: string): Promise<WriteAck> {
	client!.send({ t: "write", op: op, payload, idemKey })
	const res = await client!.next()
	expect(res.t).toBe("write.ack")
	// SAFETY: write.ack fields are exactly {ok, ref?, error?, retryable?}.
	return res as unknown as WriteAck
}

function stateDeltaOf(res: SyncRes, entity: string): StateDelta {
	const delta = res.entities[entity]
	if (delta?.kind !== "state") throw new Error(`${entity} missing or not a state delta`)
	return delta
}

beforeAll(async () => {
	claraDir = mkdtempSync(join(tmpdir(), "clara-e2e-pipe-"))
	vi.resetModules()
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: claraDir,
		SHARED_DIR: join(claraDir, "shared"),
		USERS_DIR: join(claraDir, "users"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_PLAYBOOK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
		PLAYBOOKS_DIR: claraDir + "/playbooks",
	}))
	vi.doMock("$lib/server/llm/loop-protected-chat", () => ({
		streamLoopProtectedChatCompletion: (_client: unknown, params: CapturedChatRequest) => {
			llmRequests.push({
				messages: params.messages.map((message) => ({ ...message })),
				temperature: params.temperature,
			})
			return {
				async *[Symbol.asyncIterator]() {
					if (
						params.messages.some((message) =>
							JSON.stringify(message.content).includes("hold the active run"),
						)
					) {
						await new Promise<void>((resolve) => {
							releaseBlockedChats.push(resolve)
						})
					}
					yield { choices: [{ index: 0, delta: { content: "hello from the pipe" } }] }
				},
			}
		},
		createLoopProtectedChatCompletion: () => ({}),
	}))

	const { createApp } = await import("../../../app")
	const app = createApp()
	const { serve } = await import("@hono/node-server")
	const port = await new Promise<number>((resolve) => {
		server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
	})
	baseURL = `http://127.0.0.1:${port}`

	const login = await api("/api/auth/login", {
		method: "POST",
		body: JSON.stringify({ userId: "user-1", pin: "0000" }),
	})
	expect(login.ok).toBe(true)
	cookie = login.headers.get("set-cookie")?.split(";")[0] ?? ""

	const prefs = await api("/api/settings/device", {
		method: "POST",
		body: JSON.stringify({
			contextSize: 262144,
			defaultModel: "e2e-model",
			llmBaseUrl: "http://localhost:9",
			llmApiKey: "e2e-key",
			mcpServers: [],
		}),
	})
	expect(prefs.ok).toBe(true)
	const userPrefs = await api("/api/settings/user-preferences", {
		method: "POST",
		body: JSON.stringify({ workspace: claraDir }),
	})
	expect(userPrefs.ok).toBe(true)

	const cloudflarePort = await unusedTcpPort()
	const edgeDir = join(claraDir, "edge")
	mkdirSync(edgeDir, { recursive: true })
	writeFileSync(
		join(edgeDir, "cloudflare-proxy.json"),
		JSON.stringify({
			host: "clara.test",
			port: cloudflarePort,
			path: "/api/pipe/ws",
			users: ["user-1"],
			defaultUser: "user-1",
			bearerToken: "bearer_token_12345678901234567890",
		}),
	)

	// Start the pipe edge (production starts it via startBackgroundServices).
	const { startPipeEdge, pipeState } = await import("$lib/server/edge")
	startPipeEdge()
	const deadline = Date.now() + 90_000
	while (Date.now() < deadline) {
		const state = pipeState()
		if (state.running && state.cloudflare?.running) break
		await new Promise((r) => setTimeout(r, 50))
	}
	expect(pipeState().running).toBe(true)
	expect(pipeState().cloudflare?.running).toBe(true)
	pipePort = pipeState().port!

	// The "pinned identity" the phone got from the QR (here: the status API).
	const status = await json<{ enabled: boolean; port: number; pubkey: string | null }>(await api("/api/pipe/status"))
	expect(status.enabled).toBe(true)
	boxPubkey = status.pubkey!

	const keypair = generateKeyPairSync("ed25519")
	const spki = keypair.publicKey.export({ type: "spki", format: "der" }) as Buffer
	phonePubkey = spki.subarray(spki.length - 32).toString("base64")
	phonePrivateKey = keypair.privateKey
}, 120_000)

afterAll(async () => {
	for (const c of openedClients) c.close()
	client?.close()
	const { stopPipeEdge } = await import("$lib/server/edge")
	await stopPipeEdge()
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	rmSync(claraDir, { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/paths")
	vi.doUnmock("$lib/server/llm/loop-protected-chat")
})

describe("pipe e2e (M3 gate: real TLS, real server, pinned identity)", () => {
	it("pairs via PIN, syncs with a verified checksum, and round-trips a write", async () => {
		await handshakeAndPair()

		// Baseline sync: well-formed, checksum verified inside sync().
		const base = await sync()
		expect(base.entities.messages).toBeDefined()
		expect(base.entities.todos).toBeDefined()

		// A canonical change made somewhere other than this phone (the web UI in
		// this case) wakes the connected client immediately. The phone does not
		// need to poll Core on a timer to discover it.
		const webTodo = await json<{ id: number }>(
			await api("/api/todos", {
				method: "POST",
				body: JSON.stringify({ title: "Created in the web UI" }),
			}),
		)
		const wake = await Promise.race([
			client!.nextEvent(),
			new Promise<never>((_, reject) => setTimeout(() => reject(new Error("phone was not woken")), 1_000)),
		])
		expect(wake.t).toBe("event.push")
		expect(wake.type).toBe("sync.available")
		const wakeData = wake.data as { entities?: unknown }
		expect(wakeData.entities).toEqual(expect.arrayContaining(["todos"]))
		const afterWebChange = await sync()
		expect(
			stateDeltaOf(afterWebChange, "todos").snapshot?.some(
				(todo) => todo.id === webTodo.id && todo.title === "Created in the web UI",
			),
		).toBe(true)

		// Phones can request smaller resumable frames for constrained links.
		const boundedSession = await write("session.create", { name: "Bounded sync" }, "e2e-session-bounded-0001")
		const boundedSessionId = boundedSession.ref?.id
		expect(boundedSessionId).toBeTypeOf("string")
		const boundedReplace = await write(
			"session.replace",
			{
				sessionId: boundedSessionId,
				messages: [
					{ role: "user", content: "one" },
					{ role: "assistant", content: "two" },
					{ role: "user", content: "three" },
				],
			},
			"e2e-session-bounded-replace-0001",
		)
		expect(boundedReplace.ok).toBe(true)
		const bounded = await sync({}, 2)
		expect(bounded.truncated).toBe(true)
		expect((bounded.entities.messages as LogDelta).added).toHaveLength(2)
		expect(stateDeltaOf(bounded, "sessions").snapshot?.some((session) => session.id === boundedSessionId)).toBe(
			true,
		)

		// Write: create a todo through the pipe.
		const ack = await write("todo.create", { title: "Pipe todo", priority: "low" }, "e2e-pipe-todo-0001")
		expect(ack.ok).toBe(true)
		expect(ack.ref?.id).toBeTypeOf("number")
		const todoId = ack.ref!.id!

		// Sync again → the todo appears in a fresh state snapshot.
		const after = await sync()
		const todos = stateDeltaOf(after, "todos")
		expect(todos.snapshot?.some((t) => t.id === todoId && t.title === "Pipe todo")).toBe(true)

		// Idempotent replay: same idemKey → the SAME ack, no second todo.
		const replay = await write("todo.create", { title: "Pipe todo", priority: "low" }, "e2e-pipe-todo-0001")
		expect(replay.ok).toBe(true)
		expect(replay.ref?.id).toBe(todoId)
		const after2 = await sync()
		const todos2 = stateDeltaOf(after2, "todos")
		expect(todos2.snapshot?.filter((t) => t.title === "Pipe todo")).toHaveLength(1)
	})

	it("lets a fresh phone defer historical transcripts without hiding its conversations", async () => {
		const deferred = await sync({}, undefined, "on-demand")
		expect((deferred.entities.messages as LogDelta).added).toEqual([])
		expect(stateDeltaOf(deferred, "sessions").snapshot?.length).toBeGreaterThan(0)
	})

	it("pairs a fresh device via the web QR (one-time token, no PIN)", async () => {
		// The web Connect screen mints the QR for the session's user.
		const qr = await json<{ payload: string }>(await api("/api/pipe/qr"))
		expect(qr.payload.startsWith("clara-pipe://v4?")).toBe(true)
		const [, query] = qr.payload.split("?")
		const params = new URLSearchParams(query ?? "")
		expect(params.get("pk")).toBe(boxPubkey)
		expect(params.has("host")).toBe(false)
		expect(params.get("url")).toBe("wss://clara.test/api/pipe/ws")
		expect(params.get("user")).toBe("user-1")
		expect(params.get("bearer")).toBe("bearer_token_12345678901234567890")
		expect(params.get("token")).toBeTruthy()
		expect(Number(params.get("exp")).valueOf()).toBeGreaterThan(Date.now())

		// A brand-new phone (fresh keypair) scans the QR and pairs with the token.
		const keypair = generateKeyPairSync("ed25519")
		const spki = keypair.publicKey.export({ type: "spki", format: "der" }) as Buffer
		const qrPhonePubkey = spki.subarray(spki.length - 32).toString("base64")

		const c3 = await openClient()
		openedClients.add(c3)
		c3.send({ t: "hello", role: "phone", client: { name: "qr-phone", version: "0.0.1" } })
		const c3Hello = await c3.next()
		expect(c3Hello.t).toBe("hello.ack")
		c3.send({
			t: "auth",
			phonePubkey: qrPhonePubkey,
			signature: authSignature(String(c3Hello.authChallenge), qrPhonePubkey, keypair.privateKey),
			pairingToken: params.get("token"),
			label: "qr-phone",
		})
		const authAck = await c3.next()
		expect(authAck.t).toBe("auth.ack")
		expect(authAck.user).toBe("user-1")
		c3.close()

		// The token is single-use: a DIFFERENT new phone presenting the same
		// used code is dropped (an already-paired pubkey is a different path).
		const keypair2 = generateKeyPairSync("ed25519")
		const spki2 = keypair2.publicKey.export({ type: "spki", format: "der" }) as Buffer
		const impostorPubkey = spki2.subarray(spki2.length - 32).toString("base64")
		const c4 = await openClient()
		openedClients.add(c4)
		c4.send({ t: "hello", role: "phone", client: { name: "qr-phone-2", version: "0.0.1" } })
		const c4Hello = await c4.next()
		c4.send({
			t: "auth",
			phonePubkey: impostorPubkey,
			signature: authSignature(String(c4Hello.authChallenge), impostorPubkey, keypair2.privateKey),
			pairingToken: params.get("token"),
			label: "qr-phone-2",
		})
		const outcome = await Promise.race<{ t: string; reason?: string }>([
			c4.next().then((f) => ({ t: String(f.t), reason: typeof f.reason === "string" ? f.reason : undefined })),
			new Promise<{ t: string; reason?: string }>((resolve) =>
				c4.socket.on("close", () => resolve({ t: "closed" })),
			),
		])
		if (outcome.t === "auth.reject") expect(outcome.reason).toBe("invalid_pairing_token")
		expect(["auth.reject", "closed"]).toContain(outcome.t)
		c4.close()

		// And the already-paired phone (c3's key) now authenticates with pubkey alone.
		const c5 = await openClient()
		openedClients.add(c5)
		c5.send({ t: "hello", role: "phone", client: { name: "qr-phone", version: "0.0.1" } })
		const c5Hello = await c5.next()
		c5.send({
			t: "auth",
			phonePubkey: qrPhonePubkey,
			signature: authSignature(String(c5Hello.authChallenge), qrPhonePubkey, keypair.privateKey),
		})
		expect((await c5.next()).t).toBe("auth.ack")
		c5.close()

		// Re-pairing the same installation also consumes its newly scanned QR.
		const repairQr = await json<{ payload: string }>(await api("/api/pipe/qr"))
		const repairToken = new URLSearchParams(repairQr.payload.split("?")[1] ?? "").get("token")
		const c6 = await openClient()
		openedClients.add(c6)
		c6.send({ t: "hello", role: "phone", client: { name: "qr-phone", version: "0.0.1" } })
		const c6Hello = await c6.next()
		c6.send({
			t: "auth",
			phonePubkey: qrPhonePubkey,
			signature: authSignature(String(c6Hello.authChallenge), qrPhonePubkey, keypair.privateKey),
			pairingToken: repairToken,
			label: "qr-phone",
		})
		expect((await c6.next()).t).toBe("auth.ack")
		c6.close()

		const c7 = await openClient()
		openedClients.add(c7)
		c7.send({ t: "hello", role: "phone", client: { name: "qr-phone-2", version: "0.0.1" } })
		const c7Hello = await c7.next()
		c7.send({
			t: "auth",
			phonePubkey: impostorPubkey,
			signature: authSignature(String(c7Hello.authChallenge), impostorPubkey, keypair2.privateKey),
			pairingToken: repairToken,
			label: "qr-phone-2",
		})
		const repairReuse = await Promise.race<{ t: string; reason?: string }>([
			c7.next().then((f) => ({ t: String(f.t), reason: typeof f.reason === "string" ? f.reason : undefined })),
			new Promise<{ t: string; reason?: string }>((resolve) =>
				c7.socket.on("close", () => resolve({ t: "closed" })),
			),
		])
		if (repairReuse.t === "auth.reject") expect(repairReuse.reason).toBe("invalid_pairing_token")
		expect(["auth.reject", "closed"]).toContain(repairReuse.t)
		c7.close()
	})

	it("downloads workspace files and user assets in resumable, verified chunks", async () => {
		await handshakeAndPair()
		const workspaceBytes = Buffer.alloc(450_123)
		for (let i = 0; i < workspaceBytes.length; i += 1) workspaceBytes[i] = i % 251
		writeFileSync(join(claraDir, "pipe-download.bin"), workspaceBytes)
		const resumeOffset = 12_345

		client!.send({ t: "file.get", source: "workspace", path: "pipe-download.bin", offset: resumeOffset })
		let expectedOffset = resumeOffset
		const resumed: Buffer[] = []
		let first = true
		for (;;) {
			const frame = await client!.next()
			expect(frame.t).toBe("file.chunk")
			expect(frame.source).toBe("workspace")
			expect(frame.path).toBe("pipe-download.bin")
			expect(frame.offset).toBe(expectedOffset)
			const bytes = Buffer.from(String(frame.data), "base64")
			expect(bytes.byteLength).toBeLessThanOrEqual(256 * 1024)
			if (first) {
				expect(frame.filename).toBe("pipe-download.bin")
				expect(frame.mimeType).toBe("application/octet-stream")
				expect(frame.sizeBytes).toBe(workspaceBytes.byteLength)
				first = false
			}
			if (bytes.length) resumed.push(bytes)
			expectedOffset += bytes.length
			if (frame.final === true) {
				expect(frame.fileSha256).toBe(createHash("sha256").update(workspaceBytes).digest("hex"))
				break
			}
		}
		expect(Buffer.concat(resumed)).toEqual(workspaceBytes.subarray(resumeOffset))
		expect(expectedOffset).toBe(workspaceBytes.byteLength)

		const assetBytes = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
			"base64",
		)
		const [{ runWithUserContext }, { saveAssetBuffer }] = await Promise.all([
			import("$lib/server/core/users"),
			import("$lib/server/chat/assets"),
		])
		const asset = await runWithUserContext("user-1", () =>
			saveAssetBuffer(assetBytes, { filename: "pixel.png", mimeType: "image/png", source: "upload" }),
		)
		client!.send({ t: "file.get", source: "asset", assetId: asset.id, offset: 0 })
		const assetParts: Buffer[] = []
		for (;;) {
			const frame = await client!.next()
			expect(frame.t).toBe("file.chunk")
			expect(frame.source).toBe("asset")
			expect(frame.assetId).toBe(asset.id)
			const bytes = Buffer.from(String(frame.data), "base64")
			if (bytes.length) assetParts.push(bytes)
			if (frame.final === true) {
				expect(frame.fileSha256).toBe(createHash("sha256").update(assetBytes).digest("hex"))
				break
			}
		}
		expect(Buffer.concat(assetParts)).toEqual(assetBytes)

		client!.send({ t: "file.get", source: "workspace", path: "../outside", offset: 0 })
		const rejected = await client!.next()
		expect(rejected.t).toBe("file.reject")
		expect(rejected.reason).toBe("invalid_path")

		const cancellable = Buffer.alloc(8 * 1024 * 1024, 0x5a)
		writeFileSync(join(claraDir, "cancel.bin"), cancellable)
		client!.send({ t: "file.get", source: "workspace", path: "cancel.bin", offset: 0 })
		const firstChunk = await client!.next()
		expect(firstChunk.t).toBe("file.chunk")
		const targetReq = Number(firstChunk.req)
		expect(Number.isSafeInteger(targetReq)).toBe(true)
		let bytesBeforeCancel = Buffer.from(String(firstChunk.data), "base64").byteLength
		let sawFinal = firstChunk.final === true
		client!.send({ t: "file.cancel", targetReq })
		client!.send({ t: "ping" })
		for (;;) {
			const frame = await client!.next()
			if (frame.t === "pong") break
			if (frame.t === "file.chunk" && frame.req === targetReq) {
				bytesBeforeCancel += Buffer.from(String(frame.data), "base64").byteLength
				sawFinal ||= frame.final === true
			}
		}
		expect(bytesBeforeCancel).toBeLessThan(cancellable.byteLength)
		expect(sawFinal).toBe(false)
	})

	it("resumes and idempotently publishes verified workspace and asset uploads", async () => {
		await handshakeAndPair()
		const bytes = Buffer.alloc(400_123)
		for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 7) % 251
		const uploadId = "11111111-2222-4333-8444-555555555555"
		const init = {
			t: "file.put" as const,
			uploadId,
			source: "workspace",
			path: "uploaded/from-phone.bin",
			filename: "from-phone.bin",
			mimeType: "application/octet-stream",
			sizeBytes: bytes.byteLength,
			fileSha256: createHash("sha256").update(bytes).digest("hex"),
			overwrite: false,
		}
		client!.send(init)
		let ack = await client!.next()
		expect(ack.t).toBe("file.put.ack")
		expect(ack.nextOffset).toBe(0)

		const first = bytes.subarray(0, 123_456)
		client!.send({ t: "file.put.chunk", uploadId, offset: 0, data: first.toString("base64") })
		ack = await client!.next()
		expect(ack.t).toBe("file.put.ack")
		expect(ack.nextOffset).toBe(first.byteLength)

		// Re-init with the same identity is the reconnect/resume handshake.
		client!.send(init)
		ack = await client!.next()
		expect(ack.nextOffset).toBe(first.byteLength)
		const second = bytes.subarray(first.byteLength, first.byteLength + 200_000)
		client!.send({
			t: "file.put.chunk",
			uploadId,
			offset: first.byteLength,
			data: second.toString("base64"),
		})
		ack = await client!.next()
		expect(ack.nextOffset).toBe(first.byteLength + second.byteLength)
		const lastOffset = first.byteLength + second.byteLength
		client!.send({
			t: "file.put.chunk",
			uploadId,
			offset: lastOffset,
			data: bytes.subarray(lastOffset).toString("base64"),
			final: true,
		})
		ack = await client!.next()
		expect(ack.t).toBe("file.put.ack")
		expect(ack.complete).toBe(true)
		expect((ack.result as { path?: string }).path).toBe("uploaded/from-phone.bin")
		expect(readFileSync(join(claraDir, "uploaded", "from-phone.bin"))).toEqual(bytes)

		client!.send(init)
		const replay = await client!.next()
		expect(replay.t).toBe("file.put.ack")
		expect(replay.complete).toBe(true)
		expect(replay.nextOffset).toBe(bytes.byteLength)
		client!.send({ ...init, filename: "different.bin" })
		const conflict = await client!.next()
		expect(conflict.t).toBe("file.put.reject")
		expect(conflict.reason).toBe("upload_id_conflict")

		client!.send({ ...init, uploadId: "21111111-2222-4333-8444-555555555555", path: "edge/stolen.pem" })
		const protectedReject = await client!.next()
		expect(protectedReject.t).toBe("file.put.reject")
		expect(protectedReject.reason).toBe("protected_path")

		const assetBytes = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
			"base64",
		)
		const assetUploadId = "31111111-2222-4333-8444-555555555555"
		client!.send({
			t: "file.put",
			uploadId: assetUploadId,
			source: "asset",
			filename: "phone.png",
			mimeType: "image/png",
			sizeBytes: assetBytes.byteLength,
			fileSha256: createHash("sha256").update(assetBytes).digest("hex"),
		})
		expect((await client!.next()).t).toBe("file.put.ack")
		client!.send({
			t: "file.put.chunk",
			uploadId: assetUploadId,
			offset: 0,
			data: assetBytes.toString("base64"),
			final: true,
		})
		const assetAck = await client!.next()
		expect(assetAck.t).toBe("file.put.ack")
		expect(assetAck.complete).toBe(true)
		expect((assetAck.result as { id?: string }).id).toBe(assetUploadId)

		const retryUploadId = "41111111-2222-4333-8444-555555555555"
		const correct = Buffer.from("correct")
		client!.send({
			t: "file.put",
			uploadId: retryUploadId,
			source: "workspace",
			path: "uploaded/retried.txt",
			filename: "retried.txt",
			mimeType: "text/plain",
			sizeBytes: correct.byteLength,
			fileSha256: createHash("sha256").update(correct).digest("hex"),
		})
		expect((await client!.next()).t).toBe("file.put.ack")
		client!.send({
			t: "file.put.chunk",
			uploadId: retryUploadId,
			offset: 0,
			data: Buffer.from("corrupt").toString("base64"),
			final: true,
		})
		const checksumReject = await client!.next()
		expect(checksumReject.t).toBe("file.put.reject")
		expect(checksumReject.reason).toBe("checksum_mismatch")
		expect(checksumReject.nextOffset).toBe(0)
		client!.send({
			t: "file.put.chunk",
			uploadId: retryUploadId,
			offset: 0,
			data: correct.toString("base64"),
			final: true,
		})
		expect((await client!.next()).complete).toBe(true)
		expect(readFileSync(join(claraDir, "uploaded", "retried.txt"))).toEqual(correct)

		const cancelUploadId = "51111111-2222-4333-8444-555555555555"
		client!.send({ ...init, uploadId: cancelUploadId, path: "uploaded/cancelled.bin" })
		expect((await client!.next()).t).toBe("file.put.ack")
		client!.send({ t: "file.put.chunk", uploadId: cancelUploadId, offset: 1, data: "" })
		const offsetReject = await client!.next()
		expect(offsetReject.reason).toBe("offset_mismatch")
		expect(offsetReject.nextOffset).toBe(0)
		client!.send({ t: "file.put.cancel", uploadId: cancelUploadId })
		const cancelAck = await client!.next()
		expect(cancelAck.t).toBe("file.put.ack")
		expect(cancelAck.cancelled).toBe(true)

		const invalidAssetId = "61111111-2222-4333-8444-555555555555"
		const notImage = Buffer.from("nope")
		client!.send({
			t: "file.put",
			uploadId: invalidAssetId,
			source: "asset",
			filename: "fake.png",
			mimeType: "image/png",
			sizeBytes: notImage.byteLength,
			fileSha256: createHash("sha256").update(notImage).digest("hex"),
		})
		expect((await client!.next()).t).toBe("file.put.ack")
		client!.send({
			t: "file.put.chunk",
			uploadId: invalidAssetId,
			offset: 0,
			data: notImage.toString("base64"),
			final: true,
		})
		const invalidAsset = await client!.next()
		expect(invalidAsset.t).toBe("file.put.reject")
		expect(invalidAsset.reason).toBe("unsupported_image")

		const meetingUploadId = "71111111-2222-4333-8444-555555555555"
		const meetingInit = {
			t: "file.put" as const,
			uploadId: meetingUploadId,
			source: "workspace",
			path: "uploaded/meeting.m4a",
			filename: "meeting.m4a",
			mimeType: "audio/mp4",
			sizeBytes: 1,
			fileSha256: createHash("sha256")
				.update(Buffer.from([1]))
				.digest("hex"),
			transcribeAudio: true,
			transcriptionProfile: "meeting",
		}
		client!.send(meetingInit)
		expect((await client!.next()).t).toBe("file.put.ack")
		client!.send({ ...meetingInit, transcriptionProfile: "voice_note" })
		const profileConflict = await client!.next()
		expect(profileConflict.t).toBe("file.put.reject")
		expect(profileConflict.reason).toBe("upload_id_conflict")
		client!.send({
			...meetingInit,
			uploadId: "81111111-2222-4333-8444-555555555555",
			transcriptionProfile: "other",
		})
		const invalidProfile = await client!.next()
		expect(invalidProfile.t).toBe("file.put.reject")
		expect(invalidProfile.reason).toBe("invalid_transcription_profile")
		client!.send({ t: "file.put.cancel", uploadId: meetingUploadId })
		expect((await client!.next()).cancelled).toBe(true)
	})

	it("streams a chat run started through the pipe (chat.send → stream.sub)", async () => {
		llmRequests.length = 0
		const invalid = await write(
			"chat.send",
			{ content: "invalid temperature", temperature: 3 },
			"e2e-pipe-chat-invalid-0001",
		)
		expect(invalid).toMatchObject({ ok: false, error: "temperature_out_of_range" })
		expect(llmRequests).toHaveLength(0)

		const ack = await write("chat.send", { content: "hi via pipe" }, "e2e-pipe-chat-0001")
		expect(ack.ok).toBe(true)
		const sessionId = ack.ref?.sessionId
		const runId = ack.ref?.runId
		const userMessageId = ack.ref?.userMessageId
		const assistantMessageId = ack.ref?.assistantMessageId
		expect(sessionId).toBeTypeOf("string")
		expect(runId).toBeTypeOf("string")
		expect(userMessageId).toBeTypeOf("number")
		expect(assistantMessageId).toBeTypeOf("number")

		client!.send({ t: "stream.sub", sessionId: sessionId!, runId })
		let sawText = false
		const firstEventIndexes: number[] = []
		let terminalStatus: string | null = null
		let done = false
		while (!done) {
			const frame = await client!.next()
			if (frame.t === "stream.chunk") {
				expect(frame.runId).toBe(runId)
				expect(frame.assistantMessageId).toBe(assistantMessageId)
				expect(frame.eventIndex).toBe(firstEventIndexes.length)
				firstEventIndexes.push(frame.eventIndex as number)
				const event = frame.event as { type?: string; text?: string }
				if (event.type === "text" && event.text?.includes("hello from the pipe")) sawText = true
			} else if (frame.t === "stream.end") {
				expect(frame.runId).toBe(runId)
				expect(frame.assistantMessageId).toBe(assistantMessageId)
				terminalStatus = String(frame.status)
				done = true
			}
		}
		expect(sawText).toBe(true)
		expect(terminalStatus).toBe("done")
		const firstDialogue = llmRequests[0]?.messages.filter(
			(message) =>
				message.role === "user" ||
				message.role === "assistant" ||
				(message.role === "system" && message.name === "clara_runtime"),
		)
		expect(firstDialogue?.map((message) => message.content)).toEqual([
			expect.stringContaining(`"message_id":${String(userMessageId)}`),
			"hi via pipe",
		])
		expect(firstDialogue?.[0]).toMatchObject({ role: "system", name: "clara_runtime" })
		expect(firstDialogue?.at(-1)?.role).toBe("user")

		// Re-subscribe AFTER completion: the most-recent-run fallback must
		// replay the buffered events and end again (the chat.send ack →
		// stream.sub race the app always faces).
		client!.send({ t: "stream.sub", sessionId: sessionId!, runId })
		let replayedText = false
		const replayEventIndexes: number[] = []
		let replayEnd = ""
		let replayDone = false
		while (!replayDone) {
			const frame = await client!.next()
			if (frame.t === "stream.chunk") {
				expect(frame.runId).toBe(runId)
				expect(frame.assistantMessageId).toBe(assistantMessageId)
				replayEventIndexes.push(frame.eventIndex as number)
				const event = frame.event as { type?: string; text?: string }
				if (event.type === "text" && event.text?.includes("hello from the pipe")) replayedText = true
			} else if (frame.t === "stream.end") {
				expect(frame.runId).toBe(runId)
				expect(frame.assistantMessageId).toBe(assistantMessageId)
				replayEnd = String(frame.status)
				replayDone = true
			}
		}
		expect(replayedText).toBe(true)
		expect(replayEnd).toBe("done")
		expect(replayEventIndexes).toEqual(firstEventIndexes)

		const resumeAfter = firstEventIndexes.at(-2) ?? firstEventIndexes.at(-1) ?? 0
		client!.send({ t: "stream.sub", sessionId: sessionId!, runId, afterEventIndex: resumeAfter })
		const resumedEventIndexes: number[] = []
		while (true) {
			const frame = await client!.next()
			if (frame.t === "stream.chunk") resumedEventIndexes.push(frame.eventIndex as number)
			if (frame.t === "stream.end") break
		}
		expect(resumedEventIndexes).toEqual(firstEventIndexes.filter((index) => index > resumeAfter))

		const agentAck = await write("session.agent", { sessionId, agentId: "magi" }, "e2e-pipe-chat-agent-0001")
		expect(agentAck.ok).toBe(true)
		const requestCount = llmRequests.length
		const followUp = await write(
			"chat.send",
			{ sessionId, content: "follow up via pipe", temperature: 0.42 },
			"e2e-pipe-chat-0002",
		)
		expect(followUp.ok).toBe(true)
		client!.send({ t: "stream.sub", sessionId: sessionId! })
		while (true) {
			const frame = await client!.next()
			if (frame.t === "stream.end") break
		}

		// A delayed subscriber must still receive the requested first run, not
		// whichever run happened most recently in the same session.
		client!.send({ t: "stream.sub", sessionId: sessionId!, runId })
		let exactReplay = ""
		while (true) {
			const frame = await client!.next()
			if (frame.t === "stream.chunk") {
				expect(frame.runId).toBe(runId)
				const event = frame.event as { type?: string; text?: string }
				if (event.type === "text") exactReplay += event.text ?? ""
			}
			if (frame.t === "stream.end") break
		}
		expect(exactReplay).toContain("hello from the pipe")
		expect(exactReplay).not.toContain("follow up")

		const secondRequest = llmRequests[requestCount]
		expect(secondRequest?.temperature).toBe(0.42)
		expect(secondRequest?.messages.some((message) => String(message.content).includes("MAGI system"))).toBe(true)
		const dialogue = secondRequest?.messages
			.filter(
				(message) =>
					message.role === "user" ||
					message.role === "assistant" ||
					(message.role === "system" && message.name === "clara_runtime"),
			)
			.map((message) => message.content)
		expect(dialogue?.slice(0, 6)).toEqual([
			expect.stringContaining(`"message_id":${String(userMessageId)}`),
			"hi via pipe",
			expect.stringContaining(`"message_id":${String(assistantMessageId)}`),
			"hello from the pipe",
			expect.stringContaining(`"message_id":${String(followUp.ref?.userMessageId)}`),
			"follow up via pipe",
		])
	})

	it("keeps a message retryable when an earlier response is still running", async () => {
		releaseBlockedChats.length = 0
		const active = await write("chat.send", { content: "hold the active run" }, "e2e-pipe-chat-held-0001")
		expect(active.ok).toBe(true)
		const sessionId = active.ref?.sessionId
		expect(sessionId).toBeTypeOf("string")

		let competing: WriteAck
		try {
			competing = await write(
				"chat.send",
				{ sessionId, content: "deliver me when the response finishes" },
				"e2e-pipe-chat-held-0002",
			)
		} finally {
			await vi.waitFor(() => expect(releaseBlockedChats).toHaveLength(1))
			finishBlockedChat()
			client!.send({ t: "stream.sub", sessionId: sessionId! })
			while ((await client!.next()).t !== "stream.end") {
				// Drain the held run so the shared e2e session remains clean.
			}
		}

		expect(competing!).toMatchObject({ ok: false, error: "run_in_progress", retryable: true })
	})

	it("keeps two chat stream subscriptions alive on one pipe connection", async () => {
		releaseBlockedChats.length = 0
		const first = await write("chat.send", { content: "hold the active run one" }, "e2e-pipe-parallel-0001")
		const second = await write("chat.send", { content: "hold the active run two" }, "e2e-pipe-parallel-0002")
		expect(first.ok).toBe(true)
		expect(second.ok).toBe(true)
		client!.send({ t: "stream.sub", sessionId: first.ref!.sessionId!, runId: first.ref!.runId! })
		client!.send({ t: "stream.sub", sessionId: second.ref!.sessionId!, runId: second.ref!.runId! })
		await vi.waitFor(() => expect(releaseBlockedChats).toHaveLength(2))
		finishBlockedChat()

		const chunks = new Set<string>()
		const ended = new Set<string>()
		while (ended.size < 2) {
			const frame = await client!.next()
			if (frame.t === "stream.chunk") chunks.add(String(frame.runId))
			if (frame.t === "stream.end") ended.add(String(frame.runId))
		}
		expect(chunks).toEqual(new Set([first.ref!.runId!, second.ref!.runId!]))
		expect(ended).toEqual(new Set([first.ref!.runId!, second.ref!.runId!]))
	})

	it("atomically replaces chat history and replays the idempotent acknowledgement", async () => {
		const created = await write("session.create", { name: "Pipe replacement" }, "e2e-session-create-replace-0001")
		const sessionId = created.ref?.id
		expect(sessionId).toBeTypeOf("string")
		const payload = {
			sessionId,
			messages: [
				{ role: "user", content: "edited question" },
				{ role: "assistant", content: "retained answer" },
			],
		}
		const ack = await write("session.replace", payload, "e2e-session-replace-0001")
		expect(ack.ok).toBe(true)
		const replay = await write("session.replace", payload, "e2e-session-replace-0001")
		expect({ ok: replay.ok, ref: replay.ref }).toEqual({ ok: ack.ok, ref: ack.ref })

		const messages = await json<{ role: string; content: unknown }[]>(
			await api(`/api/sessions/${sessionId}/messages`),
		)
		expect(messages).toHaveLength(2)
		expect(messages.map((message) => message.role)).toEqual(["user", "assistant"])
		expect(JSON.stringify(messages[0].content)).toContain("edited question")
	})

	it("publishes a field-scoped contact snapshot atomically over the authenticated pipe", async () => {
		const configure = await write(
			"phone.contact.configure",
			{ enabled: true, mode: "all", fields: ["names", "phone_numbers"] },
			"e2e-contact-configure-0001",
		)
		expect(configure).toMatchObject({
			ok: true,
			ref: { enabled: true, mode: "all", fields: ["names", "phone_numbers"] },
		})
		const scanId = "11111111-1111-4111-8111-111111111111"
		expect(await write("phone.contact.scan.begin", { scanId }, "e2e-contact-scan-begin-0001")).toMatchObject({
			ok: true,
			ref: { scanId, resumed: false },
		})
		const contact = {
			id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
			schemaVersion: 1,
			providerFingerprint: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
			displayName: "Alex Example",
			name: { given: "Alex", family: "Example" },
			phones: [{ number: "+30 111 222", normalizedNumber: "30111222", label: "Mobile", isPrimary: true }],
			sourceUpdatedAt: 1_787_700_000_000,
			observedAt: 1_787_700_001_000,
		}
		const batch = await write(
			"phone.contact.batch",
			{ scanId, batchIndex: 0, contacts: [contact] },
			"e2e-contact-scan-batch-0001",
		)
		expect(batch).toMatchObject({ ok: true, ref: { accepted: 1, duplicate: false } })
		const replay = await write(
			"phone.contact.batch",
			{ scanId, batchIndex: 0, contacts: [contact] },
			"e2e-contact-scan-batch-0001",
		)
		expect({ ok: replay.ok, ref: replay.ref }).toEqual({ ok: batch.ok, ref: batch.ref })
		expect(
			await write(
				"phone.contact.scan.finish",
				{ scanId, batchCount: 1, contactCount: 1 },
				"e2e-contact-scan-finish-0001",
			),
		).toMatchObject({ ok: true, ref: { published: 1, removed: 0 } })

		const rejectedScanId = "22222222-2222-4222-8222-222222222222"
		expect(
			await write("phone.contact.scan.begin", { scanId: rejectedScanId }, "e2e-contact-scan-begin-0002"),
		).toMatchObject({ ok: true })
		expect(
			await write(
				"phone.contact.batch",
				{
					scanId: rejectedScanId,
					batchIndex: 0,
					contacts: [{ ...contact, emails: [{ address: "alex@example.test" }] }],
				},
				"e2e-contact-scan-batch-0002",
			),
		).toMatchObject({ ok: false, error: "contact_field_not_approved", retryable: false })
	})

	it("stores consented phone context and named places over the authenticated pipe", async () => {
		const configured = await write(
			"phone.context.configure",
			{
				locationMode: "background",
				precision: "precise",
				activityEnabled: true,
				deviceStateEnabled: true,
				bluetoothEnabled: false,
				approvedBluetoothDevices: [],
				retentionDays: 30,
				sampleIntervalMinutes: 30,
			},
			"e2e-phone-context-configure-0001",
		)
		expect(configured).toMatchObject({
			ok: true,
			ref: { locationMode: "background", precision: "precise", retentionDays: 30 },
		})

		const placeId = "77777777-7777-4777-8777-777777777777"
		expect(
			await write(
				"phone.context.place.upsert",
				{
					id: placeId,
					name: "Test place",
					latitude: 40.1,
					longitude: 22.2,
					radiusMeters: 150,
					enabled: true,
				},
				"e2e-phone-context-place-0001",
			),
		).toMatchObject({ ok: true, ref: { id: placeId, name: "Test place" } })

		const observedAt = Date.now()
		const observationId = "88888888-8888-4888-8888-888888888888"
		const observed = await write(
			"phone.context.observe",
			{
				observations: [
					{
						id: observationId,
						schemaVersion: 1,
						kind: "location",
						observedAt,
						source: "android",
						provenance: "fused_location",
						sensitivity: "precise_location",
						data: {
							latitude: 40.1,
							longitude: 22.2,
							accuracyMeters: 9,
							precision: "precise",
							provider: "fused",
							isMock: false,
							captureReason: "current_request",
						},
					},
				],
			},
			"e2e-phone-context-observe-0001",
		)
		expect(observed).toMatchObject({ ok: true, ref: { accepted: 1, duplicates: 0 } })
		expect(
			await write(
				"phone.context.observe",
				{
					observations: [
						{
							id: "99999999-9999-4999-8999-999999999999",
							schemaVersion: 1,
							kind: "device_state",
							observedAt,
							source: "android",
							provenance: "android_system",
							sensitivity: "device_context",
							data: {
								batteryPercent: 80,
								charging: false,
								powerSave: false,
								network: { type: "wifi", metered: false, validated: true },
								headset: "none",
								bluetooth: [{ id: "a".repeat(64), name: "Not approved", connected: true }],
							},
						},
					],
				},
				"e2e-phone-context-observe-0002",
			),
		).toMatchObject({ ok: false, error: "phone_context_bluetooth_not_approved" })

		const state = await sync({})
		expect(stateDeltaOf(state, "contextPreferences").snapshot).toEqual([
			expect.objectContaining({ id: "preferences", locationMode: "background" }),
		])
		expect(stateDeltaOf(state, "contextPlaces").snapshot).toEqual([
			expect.objectContaining({ id: placeId, name: "Test place" }),
		])

		const [{ runWithUserContext }, { queuePhoneDeviceCommand }] = await Promise.all([
			import("$lib/server/core/users"),
			import("$lib/server/phone-device/commands"),
		])
		const locationCommand = runWithUserContext("user-1", () =>
			queuePhoneDeviceCommand(phonePubkey, { kind: "location_current", precision: "precise" }),
		)
		const navigationCommand = runWithUserContext("user-1", () =>
			queuePhoneDeviceCommand(phonePubkey, {
				kind: "navigation_prepare",
				query: "Test place",
				mode: "navigate",
			}),
		)
		const commands = await sync({})
		expect(stateDeltaOf(commands, "deviceCommands").snapshot).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: locationCommand.id,
					kind: "location_current",
					confirmation_policy: "preauthorized",
				}),
				expect.objectContaining({
					id: navigationCommand.id,
					kind: "navigation_prepare",
					confirmation_policy: "always",
				}),
			]),
		)
		expect(
			await write(
				"phone.device.command.result",
				{ id: locationCommand.id, status: "executed", observation_id: observationId },
				"e2e-phone-location-result-0001",
			),
		).toMatchObject({ ok: true, ref: { completed: true } })
	})

	it("stores granular Health Connect changes over the authenticated pipe", async () => {
		const now = Date.now()
		expect(
			await write(
				"phone.health.configure",
				{
					enabled: true,
					readTypes: ["steps", "weight"],
					writeTypes: ["weight"],
					historyDays: 30,
					backgroundRead: true,
					retentionDays: 365,
					updatedAt: now,
				},
				"e2e-phone-health-configure-0001",
			),
		).toMatchObject({
			ok: true,
			ref: { enabled: true, readTypes: ["steps", "weight"], writeTypes: ["weight"] },
		})
		const batch = {
			batchId: "ae4b1633-e3f5-4a80-ab89-caf83982623e",
			observedAt: now,
			changes: [
				{
					kind: "upsert",
					record: {
						schemaVersion: 1,
						recordId: "e2e-health-weight",
						recordType: "weight",
						dataOriginPackage: "com.example.scale",
						clientRecordId: null,
						clientRecordVersion: 0,
						recordingMethod: 1,
						lastModifiedAt: now,
						observedAt: now,
						time: now,
						values: { kilograms: 74.2 },
					},
				},
			],
		}
		const accepted = await write("phone.health.batch", batch, "e2e-phone-health-batch-0001")
		expect(accepted).toMatchObject({ ok: true, ref: { upserted: 1, deleted: 0 } })
		const replay = await write("phone.health.batch", batch, "e2e-phone-health-batch-0001")
		expect({ ok: replay.ok, ref: replay.ref }).toEqual({ ok: accepted.ok, ref: accepted.ref })

		const [{ runWithUserContext }, { queuePhoneDeviceCommand }] = await Promise.all([
			import("$lib/server/core/users"),
			import("$lib/server/phone-device/commands"),
		])
		const command = runWithUserContext("user-1", () =>
			queuePhoneDeviceCommand(phonePubkey, {
				kind: "health_write",
				record: { recordType: "weight", time: now, values: { kilograms: 74.3 } },
			}),
		)
		const commands = await sync({})
		expect(stateDeltaOf(commands, "deviceCommands").snapshot).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					id: command.id,
					kind: "health_write",
					record_type: "weight",
					confirmation_policy: "biometric",
				}),
			]),
		)
		expect(
			await write(
				"phone.device.command.result",
				{ id: command.id, status: "executed", health_record_id: "e2e-health-clara-weight" },
				"e2e-phone-health-write-result-0001",
			),
		).toMatchObject({ ok: true, ref: { completed: true } })
	})

	it("revocation forces re-pairing (G3 lost-device path)", async () => {
		const [{ runWithUserContext }, { listPhoneContacts }, phoneContext, phoneHealth] = await Promise.all([
			import("$lib/server/core/users"),
			import("$lib/server/phone-contacts/store"),
			import("$lib/server/phone-context/store"),
			import("$lib/server/phone-health/store"),
		])
		expect(runWithUserContext("user-1", () => listPhoneContacts(phonePubkey))).toHaveLength(1)
		expect(
			runWithUserContext("user-1", () => phoneContext.listPhoneContextObservations({ limit: 10 }, phonePubkey)),
		).toHaveLength(1)
		expect(runWithUserContext("user-1", () => phoneHealth.listPhoneHealthRecords({}, phonePubkey))).toHaveLength(1)
		// Find the device and revoke it through the web API.
		const { devices } = await json<{ devices: { id: number; label: string }[] }>(await api("/api/pipe/devices"))
		const mine = devices.find((d) => d.label === phoneLabel)
		expect(mine).toBeDefined()
		const revoke = await api(`/api/pipe/devices/${mine!.id}/revoke`, { method: "POST", body: "{}" })
		expect(revoke.ok).toBe(true)
		expect(runWithUserContext("user-1", () => listPhoneContacts(phonePubkey))).toEqual([])
		expect(
			runWithUserContext("user-1", () => phoneContext.listPhoneContextObservations({ limit: 10 }, phonePubkey)),
		).toEqual([])
		expect(runWithUserContext("user-1", () => phoneContext.listPhonePlaces(phonePubkey))).toEqual([])
		expect(runWithUserContext("user-1", () => phoneHealth.listPhoneHealthRecords({}, phonePubkey))).toEqual([])
		expect(runWithUserContext("user-1", () => phoneHealth.phoneHealthPreferences(phonePubkey).enabled)).toBe(false)
		expect(runWithUserContext("user-1", () => phoneContext.phoneContextPreferences(phonePubkey).locationMode)).toBe(
			"off",
		)

		// New connection: auth WITHOUT pin must be dropped (registry has no live device for this pubkey).
		const c2 = await openClient()
		c2.send({ t: "hello", role: "phone", client: { name: phoneLabel, version: "0.0.1" } })
		const c2Hello = await c2.next()
		c2.send({
			t: "auth",
			phonePubkey,
			signature: authSignature(String(c2Hello.authChallenge), phonePubkey, phonePrivateKey),
		})
		openedClients.add(c2)
		// Either an explicit reject frame or the socket drop — pairing is required.
		const outcome = await Promise.race<{ t: string }>([
			c2.next().then((f) => ({ t: String(f.t) })),
			new Promise<{ t: string }>((resolve) => c2.socket.on("close", () => resolve({ t: "closed" }))),
		])
		expect(["auth.reject", "closed"]).toContain(outcome.t)
		c2.close()

		// Re-pairing with the PIN re-activates the device (repair path).
		await handshakeAndPair()
		const after = await sync({})
		expect(after.entities.messages).toBeDefined()
	})
})

it("closes incomplete TLS handshakes without waiting for the peer", async () => {
	const { startPipeServer } = await import("$lib/server/edge/pipe-server")
	const listener = await startPipeServer(await unusedTcpPort())
	const socket = netConnect({ host: "127.0.0.1", port: listener.port })
	await once(socket, "connect")
	let closed = false
	const closing = listener.close().then(() => {
		closed = true
	})
	try {
		await expect.poll(() => closed, { timeout: 2_000 }).toBe(true)
	} finally {
		socket.destroy()
		await closing
	}
})
