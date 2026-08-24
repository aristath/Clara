/**
 * Pipe server — the box side of the pipe: one TLS TCP port, the box's
 * device-key certificate, the @clara/pipe frame protocol, and the verb
 * dispatch (hello/auth/sync/write/stream/ping/bye).
 *
 * Connection lifecycle:
 *   hello → hello.ack → auth → auth.ack → ready (verbs) → bye/close
 * Everything before auth is discarded verb-wise; auth failures reject + drop.
 */

import { createServer as createTlsServer } from "node:tls"
import { createPublicKey, randomBytes, verify } from "node:crypto"
import { appendFileSync, statSync } from "node:fs"
import { join } from "node:path"
import type { Socket } from "node:net"
import type { PipeFrame } from "@clara/pipe"
import { encodeFrame, FrameParser, PipeFrameError } from "@clara/pipe"
import type { SyncCursors } from "@clara/pipe"
import { parseChatStreamLine } from "@clara/shared"
import { edgeDir, ensurePipeCert } from "./identity"
import { consumePairingToken } from "./pairing"
import { dispatchPipeWrite } from "./bridge"
import { dispatchPipeRpc } from "./rpc"
import { computeUserSync } from "$lib/server/sync/changelog"
import { getAppHandle } from "$lib/server/core/app-db/index"
import { runWithUserContext } from "$lib/server/core/users"
import { getSessionsHandle } from "$lib/server/core/user-db"
import { loginWithPin } from "$lib/server/core/auth"
import { getChatRun, streamChatRun } from "$lib/server/chat/run-state"

export interface PipeServer {
	port: number
	close(): Promise<void>
}

export const PIPE_DEFAULT_PORT = 4100

interface ConnectionState {
	socket: Socket
	parser: FrameParser
	inputChain: Promise<void>
	outSeq: number
	phase: "handshake" | "auth" | "ready"
	deviceUser: string | null
	devicePubkey: string | null
	connectedAt: number
	closing: boolean
	authChallenge: string
	streamGeneration: number
	activeStream: ReadableStreamDefaultReader<Uint8Array> | null
}

function makeConnection(socket: Socket): ConnectionState {
	return {
		socket,
		parser: new FrameParser(),
		inputChain: Promise.resolve(),
		outSeq: 0,
		phase: "handshake",
		deviceUser: null,
		devicePubkey: null,
		connectedAt: Date.now(),
		closing: false,
		authChallenge: randomBytes(32).toString("base64url"),
		streamGeneration: 0,
		activeStream: null,
	}
}

function sendFrame(conn: ConnectionState, frame: Omit<PipeFrame, "seq">): void {
	if (conn.closing) return
	try {
		conn.outSeq += 1
		// SAFETY: every call site passes a frame with `t`; encodeFrame re-validates.
		conn.socket.write(encodeFrame({ ...frame, seq: conn.outSeq } as PipeFrame))
	} catch (err) {
		socketEnd(conn)
		void err
	}
}

function socketEnd(conn: ConnectionState): void {
	conn.closing = true
	cancelActiveStream(conn)
	if (conn.socket.destroyed) return
	try {
		conn.socket.end()
	} catch {
		conn.socket.destroy()
	}
}

function drop(conn: ConnectionState, reason: string, type: "hello.reject" | "auth.reject" = "hello.reject"): void {
	try {
		sendFrame(conn, { t: type, reason })
	} catch {
		// Reject framing failed; just drop.
	}
	socketEnd(conn)
}

/**
 * Field diagnostics: append TLS-level events (handshake failures carry the
 * server-side reason — the client's error text only says "the server
 * rejected my hello"). Bounded, best-effort; never breaks the server.
 */
const TLS_LOG_PATH = join(edgeDir(), "tls-events.log")

function logTlsEvent(kind: string, remote: string | undefined, detail?: string): void {
	try {
		const size = statSync(TLS_LOG_PATH, { throwIfNoEntry: false })?.size ?? 0
		if (size > 256 * 1024) return
		const suffix = detail ? `: ${detail}` : ""
		appendFileSync(TLS_LOG_PATH, `${new Date().toISOString()} ${kind} remote=${remote ?? "?"}${suffix}\n`)
	} catch {
		// diagnostics must never break the server
	}
}

function startPipeServer(port: number): Promise<PipeServer> {
	// P-256 leaf issued by the Ed25519 identity CA (Android's TLS client
	// cannot handshake with an Ed25519 leaf — see ensurePipeCert). Serve
	// leaf + root as one chain: clients (the pinned-trust phone) verify
	// the leaf was signed by the pinned identity key.
	const pipeCert = ensurePipeCert()
	const chainPem = pipeCert.leafCertPem.replace(/\s+$/, "") + "\n" + pipeCert.rootCertPem

	const server = createTlsServer({ key: pipeCert.leafKeyPem, cert: chainPem }, (socket) => {
		logTlsEvent("handshake-ok", socket.remoteAddress)
		const conn = makeConnection(socket)
		socket.on("data", (chunk: Buffer) => {
			try {
				for (const frame of conn.parser.feed(new Uint8Array(chunk))) {
					// Preserve wire order. In particular, an asynchronous auth must
					// finish before any sync/write frame already waiting behind it.
					// Stream relays detach after subscription setup, so they never
					// block control frames such as chat.stop, ping, or bye.
					conn.inputChain = conn.inputChain.then(() => handleFrame(conn, frame)).catch(() => socketEnd(conn))
				}
			} catch (err) {
				if (err instanceof PipeFrameError && err.fatal) {
					socketEnd(conn)
					return
				}
				socketEnd(conn)
			}
		})
		socket.on("close", () => {
			conn.closing = true
			cancelActiveStream(conn)
		})
		socket.on("error", () => {
			conn.closing = true
			cancelActiveStream(conn)
		})
	})
	server.on("tlsClientError", (err, socket) => {
		const code = (err as NodeJS.ErrnoException).code
		logTlsEvent("handshake-failure", socket.remoteAddress, `${err.message} [${code ?? "no-code"}]`)
	})

	return new Promise((resolve, reject) => {
		server.once("error", reject)
		server.listen(port, "0.0.0.0", () => {
			server.removeListener("error", reject)
			resolve({
				port,
				close: () =>
					new Promise<void>((res) => {
						server.close(() => res())
					}),
			})
		})
	})
}

async function handleFrame(conn: ConnectionState, frame: PipeFrame): Promise<void> {
	switch (frame.t) {
		case "hello":
			return handleHello(conn, frame)
		case "auth":
			return handleAuth(conn, frame)
		case "sync.req":
			return handleSync(conn, frame)
		case "write":
			return handleWrite(conn, frame)
		case "rpc.req":
			return handleRpc(conn, frame)
		case "stream.sub":
			return handleStreamSub(conn, frame)
		case "ping":
			sendFrame(conn, { t: "pong" })
			return
		case "bye":
			sendFrame(conn, { t: "bye" })
			socketEnd(conn)
			return
		default:
			sendFrame(conn, { t: "hello.reject", reason: `unsupported_frame_${String(frame.t).slice(0, 24)}` })
	}
}

function handleHello(conn: ConnectionState, frame: PipeFrame): void {
	if (conn.phase !== "handshake") {
		sendFrame(conn, { t: "hello.reject", reason: "hello_twice" })
		return
	}
	const role = frame.role
	if (role !== "phone") {
		drop(conn, "bad_role")
		return
	}
	conn.phase = "auth"
	sendFrame(conn, { t: "hello.ack", authChallenge: conn.authChallenge })
}

async function handleAuth(conn: ConnectionState, frame: PipeFrame): Promise<void> {
	if (conn.phase !== "auth") {
		sendFrame(conn, { t: "hello.reject", reason: "auth_out_of_order" })
		return
	}
	const pubkey = typeof frame.phonePubkey === "string" ? frame.phonePubkey : null
	if (!pubkey) {
		drop(conn, "missing_pubkey", "auth.reject")
		return
	}
	const signature = typeof frame.signature === "string" ? frame.signature : null
	if (!signature || !verifyPhoneAuth(pubkey, signature, conn.authChallenge)) {
		drop(conn, "invalid_phone_signature", "auth.reject")
		return
	}

	const devices = getAppHandle()
	const existing = devices.findDeviceByPubkey(pubkey)

	// Already paired: the fresh challenge signature above proved possession;
	// the registry now binds that key to its user.
	if (existing) {
		conn.deviceUser = existing.user
		conn.devicePubkey = pubkey
		conn.phase = "ready"
		devices.touchLastSeen(pubkey)
		sendFrame(conn, { t: "auth.ack", deviceId: String(existing.id), user: existing.user })
		return
	}

	// Pairing, path 1: one-time token from the web Connect QR (M4). The web
	// session that minted the token already proved the user; the token is
	// single-use and TTL-bound (edge/pairing.ts).
	const pairingToken = typeof frame.pairingToken === "string" ? frame.pairingToken : null
	if (pairingToken) {
		const label = typeof frame.label === "string" && frame.label.trim() ? frame.label.trim().slice(0, 40) : "phone"
		const userId = consumePairingToken(pairingToken)
		if (!userId) {
			drop(conn, "invalid_pairing_token", "auth.reject")
			return
		}
		const devicesStore = getAppHandle()
		const repaired = devicesStore.repairDevice(pubkey, label, userId)
		const deviceId = repaired ? null : devicesStore.registerDevice(pubkey, label, userId)
		if (deviceId === null && !repaired) {
			drop(conn, "registration_failed", "auth.reject")
			return
		}
		conn.deviceUser = userId
		conn.devicePubkey = pubkey
		conn.phase = "ready"
		devicesStore.touchLastSeen(pubkey)
		sendFrame(conn, { t: "auth.ack", deviceId: String(deviceId ?? ""), user: userId })
		return
	}

	// Pairing, path 2 (legacy/manual): prove the user's PIN, then register.
	const user = typeof frame.user === "string" ? frame.user : null
	const pin = typeof frame.pin === "string" ? frame.pin : null
	const label = typeof frame.label === "string" && frame.label.trim() ? frame.label.trim().slice(0, 40) : "phone"
	if (!user || !pin) {
		drop(conn, "pairing_requires_user_and_pin", "auth.reject")
		return
	}
	const login = await loginWithPin(user, pin)
	if (!login.ok) {
		drop(conn, "invalid_credentials", "auth.reject")
		return
	}
	const devicesStore = getAppHandle()
	const repaired = devicesStore.repairDevice(pubkey, label, user)
	const deviceId = repaired ? null : devicesStore.registerDevice(pubkey, label, user)
	if (deviceId === null && !repaired) {
		drop(conn, "registration_failed", "auth.reject")
		return
	}
	conn.deviceUser = user
	conn.devicePubkey = pubkey
	conn.phase = "ready"
	devicesStore.touchLastSeen(pubkey)
	sendFrame(conn, { t: "auth.ack", deviceId: String(deviceId ?? ""), user })
}

async function handleSync(conn: ConnectionState, frame: PipeFrame): Promise<void> {
	if (conn.phase !== "ready" || !conn.deviceUser) {
		sendFrame(conn, { t: "hello.reject", reason: "not_authenticated" })
		return
	}
	const cursors = (frame.cursors ?? {}) as SyncCursors
	const userId = conn.deviceUser
	try {
		const result = await runWithUserContext(userId, () => computeUserSync(cursors))
		sendFrame(conn, {
			t: "sync.res",
			req: frame.seq,
			batchSha256: result.batchSha256,
			entities: result.entities,
			truncated: result.truncated,
		})
	} catch (err) {
		sendFrame(conn, {
			t: "sync.res",
			req: frame.seq,
			batchSha256: "",
			entities: {},
			error: err instanceof Error ? err.message : "sync_failed",
		})
	}
}

async function handleWrite(conn: ConnectionState, frame: PipeFrame): Promise<void> {
	if (conn.phase !== "ready" || !conn.deviceUser) {
		sendFrame(conn, { t: "hello.reject", reason: "not_authenticated" })
		return
	}
	const op = frame.op as string
	const payload = (frame.payload ?? {}) as Record<string, unknown>
	const idemKey = typeof frame.idemKey === "string" ? frame.idemKey : ""
	const result = await dispatchPipeWrite(conn.deviceUser, op as never, payload, idemKey)
	sendFrame(conn, {
		t: "write.ack",
		req: frame.seq,
		ok: result.ok,
		ref: result.ref,
		error: result.error,
		retryable: result.retryable,
	})
}

async function handleRpc(conn: ConnectionState, frame: PipeFrame): Promise<void> {
	if (conn.phase !== "ready" || !conn.deviceUser) {
		sendFrame(conn, { t: "hello.reject", reason: "not_authenticated" })
		return
	}
	const method = typeof frame.method === "string" ? frame.method : ""
	const params =
		typeof frame.params === "object" && frame.params !== null && !Array.isArray(frame.params)
			? (frame.params as Record<string, unknown>)
			: {}
	const result = await dispatchPipeRpc(conn.deviceUser, method as never, params)
	sendFrame(conn, {
		t: "rpc.res",
		req: frame.seq,
		ok: result.ok,
		result: result.result,
		error: result.error,
	})
}

function handleStreamSub(conn: ConnectionState, frame: PipeFrame): void {
	if (conn.phase !== "ready" || !conn.deviceUser) {
		sendFrame(conn, { t: "hello.reject", reason: "not_authenticated" })
		return
	}
	const sessionId = typeof frame.sessionId === "string" ? frame.sessionId : null
	if (!sessionId) {
		sendFrame(conn, { t: "stream.reject", req: frame.seq, sessionId: "", reason: "session_id_required" })
		return
	}
	const userId = conn.deviceUser
	// Active run first; otherwise the most recent COMPLETED run for the session
	// (kept in memory until cleanup) — the app always faces the race where its
	// chat.send run finishes before its stream.sub arrives, and reconnect
	// replay must cover it. Falls back to a reject if even the recent run was
	// cleaned up (the app then falls back to sync).
	const run = runWithUserContext(userId, () => {
		const active = getChatRun(null, sessionId)
		if (active) return active
		const last = getSessionsHandle()
			.db.prepare(`SELECT id FROM chat_run_records WHERE ref_id = ? ORDER BY rowid DESC LIMIT 1`)
			.get(sessionId) as { id: string } | undefined
		return last ? (getChatRun(last.id, null) ?? null) : null
	})
	if (!run) {
		sendFrame(conn, { t: "stream.reject", req: frame.seq, sessionId, reason: "no_active_run" })
		return
	}

	// Relay the core's structured stream (NDJSON ChatStreamEvents) as
	// stream.chunk frames until the run ends, then stream.end with the
	// terminal status.
	const response = runWithUserContext(userId, () => streamChatRun(run, true))
	const reader = response.body?.getReader()
	if (!reader) {
		sendFrame(conn, { t: "stream.reject", req: frame.seq, sessionId, reason: "stream_unavailable" })
		return
	}
	cancelActiveStream(conn)
	const generation = ++conn.streamGeneration
	conn.activeStream = reader
	void relayStream(conn, reader, sessionId, run, generation)
}

function cancelActiveStream(conn: ConnectionState): void {
	const reader = conn.activeStream
	conn.activeStream = null
	conn.streamGeneration += 1
	if (reader) void reader.cancel().catch(() => undefined)
}

async function relayStream(
	conn: ConnectionState,
	reader: ReadableStreamDefaultReader<Uint8Array>,
	sessionId: string,
	run: ReturnType<typeof getChatRun> & {},
	generation: number,
): Promise<void> {
	const decoder = new TextDecoder()
	let buffer = ""
	try {
		for (;;) {
			const { done, value } = await reader.read()
			if (done) break
			buffer += decoder.decode(value, { stream: true })
			let nl: number
			while ((nl = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, nl)
				buffer = buffer.slice(nl + 1)
				const event = parseChatStreamLine(line)
				if (event && !conn.closing) {
					sendFrame(conn, { t: "stream.chunk", sessionId, event })
				}
			}
			if (conn.closing || conn.streamGeneration !== generation) {
				await reader.cancel().catch(() => undefined)
				break
			}
		}
	} catch {
		// Client vanished mid-relay.
	} finally {
		if (conn.activeStream === reader) conn.activeStream = null
		if (!conn.closing && conn.streamGeneration === generation) {
			sendFrame(conn, { t: "stream.end", sessionId, status: run.status === "running" ? "done" : run.status })
		}
	}
}

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex")

export function phoneAuthMessage(challenge: string, phonePubkey: string): Buffer {
	return Buffer.from(`clara-pipe-auth-v1\n${challenge}\n${phonePubkey}`, "utf8")
}

export function verifyPhoneAuth(phonePubkey: string, signature: string, challenge: string): boolean {
	try {
		const raw = Buffer.from(phonePubkey, "base64")
		const sig = Buffer.from(signature, "base64")
		if (raw.length !== 32 || sig.length !== 64 || !challenge) return false
		const key = createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: "der", type: "spki" })
		return verify(null, phoneAuthMessage(challenge, phonePubkey), key, sig)
	} catch {
		return false
	}
}

export { startPipeServer }
