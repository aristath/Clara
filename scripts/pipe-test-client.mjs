/**
 * Pipe test client — the box-side smoke tool for the pipe (M3).
 *
 * Self-contained: no TS imports (inline frame codec — the wire format is the
 * frozen CLP1 header + JSON from packages/clara-pipe). Connects over TLS with
 * the box's public key PINNED (as the app will), then walks the flow:
 * hello → auth (PIN) → sync → todo.create → chat.send → stream → bye.
 *
 * Usage (on the box, from the repo root):
 *   node scripts/pipe-test-client.mjs --port 4100 --pk <base64> --user user-1 --pin XXXX [--content "hello"]
 *
 * Get the port + pinned pubkey from the web Connect screen (or
 * `GET /api/pipe/status` / `GET /api/pipe/qr` with a logged-in cookie).
 */

import { X509Certificate, createPublicKey, generateKeyPairSync, randomUUID } from "node:crypto"
import { connect as netConnect } from "node:net"
import { connect as tlsConnect } from "node:tls"
import process from "node:process"

const args = Object.fromEntries(
	process.argv
		.slice(2)
		.filter((a) => a.startsWith("--"))
		.map((a) => {
			const i = process.argv.indexOf(a)
			return [a.slice(2), process.argv[i + 1]]
		}),
)

const port = Number(args.port ?? 4100)
const boxPubkey = args.pk
const user = args.user
const pin = args.pin
const content = args.content ?? "hello from the pipe smoke client"
const host = args.host ?? "127.0.0.1"
const socks5 = args.socks5 // "host:port" — route the connection through a SOCKS5 proxy (e.g. a local tor)

if (!boxPubkey || !user || !pin) {
	console.error(
		"Usage: node scripts/pipe-test-client.mjs --port 4100 --pk <base64-pubkey> --user <id> --pin <pin> [--content ...] [--host ...]",
	)
	process.exit(2)
}

// ---------------------------------------------------------------------------
// Minimal CLP1 codec (mirrors packages/clara-pipe — header: "CLP1" + BE u32 len)
// ---------------------------------------------------------------------------
const MAGIC = 0x43_4c_50_31
const encoder = new TextEncoder()
const decoder = new TextDecoder("utf-8")

function encodeFrame(frame) {
	const payload = encoder.encode(JSON.stringify(frame))
	const out = Buffer.alloc(8 + payload.length)
	out.writeUInt32BE(MAGIC, 0)
	out.writeUInt32BE(payload.length, 4)
	out.set(payload, 8)
	return out
}

class FrameReader {
	constructor() {
		this.buf = Buffer.alloc(0)
		this.waiters = []
	}

	feed(chunk) {
		this.buf = Buffer.concat([this.buf, chunk])
		while (this.buf.length >= 8) {
			const len = this.buf.readUInt32BE(4)
			if (this.buf.readUInt32BE(0) !== MAGIC) throw new Error("bad magic")
			if (this.buf.length < 8 + len) break
			const payload = this.buf.subarray(8, 8 + len)
			this.buf = this.buf.subarray(8 + len)
			let frame
			try {
				frame = JSON.parse(decoder.decode(payload))
			} catch {
				throw new Error("invalid frame payload")
			}
			const waiter = this.waiters.shift()
			if (waiter) waiter.resolve(frame)
			else this.pending ??= []
			if (waiter) return
			this.pending.push(frame)
		}
	}

	next() {
		if (this.pending?.length) return Promise.resolve(this.pending.shift())
		return new Promise((resolve, reject) => {
			this.waiters.push({ resolve, reject })
		})
	}
}

// ---------------------------------------------------------------------------
// Optional SOCKS5 tunnel (minimal client, no auth) — for reaching the box
// through a local tor when the target is an .onion address.
// ---------------------------------------------------------------------------
function socksReader(sock) {
	// Buffer-aware: a TCP chunk may carry more bytes than the current wait
	// expects (tor sends the whole SOCKS5 reply in one packet); the excess
	// must be retained, not discarded.
	let pending = Buffer.alloc(0)
	let waiter = null
	sock.on("data", (c) => {
		pending = Buffer.concat([pending, c])
		if (waiter && pending.length >= waiter.n) {
			const { n, res } = waiter
			waiter = null
			const out = pending.subarray(0, n)
			pending = pending.subarray(n)
			res(out)
		}
	})
	sock.on("error", (e) => {
		if (waiter) {
			waiter.rej(e)
			waiter = null
		}
	})
	return (n) =>
		new Promise((res, rej) => {
			if (pending.length >= n) {
				const out = pending.subarray(0, n)
				pending = pending.subarray(n)
				res(out)
			} else waiter = { n, res, rej }
		})
}

async function socks5Tunnel(proxyHost, proxyPort, host, port) {
	const sock = netConnect(proxyPort, proxyHost)
	await new Promise((res, rej) => {
		sock.once("connect", res)
		sock.once("error", rej)
	})
	const read = socksReader(sock)
	sock.write(Buffer.from([0x05, 0x01, 0x00]))
	const greet = await read(2)
	if (greet[0] !== 0x05 || greet[1] !== 0x00) throw new Error(`socks5: no acceptable auth method (got ${greet[1]})`)
	const hBuf = Buffer.from(host, "utf8")
	sock.write(
		Buffer.concat([
			Buffer.from([0x05, 0x01, 0x00, 0x03, hBuf.length]),
			hBuf,
			Buffer.from([(port >> 8) & 0xff, port & 0xff]),
		]),
	)
	const head = await read(4)
	if (head[0] !== 0x05 || head[1] !== 0x00) throw new Error(`socks5: connect failed (rep=${head[1]})`)
	const atyp = head[3]
	if (atyp === 3) {
		const [lenByte] = await read(1)
		await read(lenByte + 2)
	} else {
		await read((atyp === 1 ? 4 : 16) + 2)
	}
	return sock
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------
const keypair = generateKeyPairSync("ed25519")
const spki = keypair.publicKey.export({ type: "spki", format: "der" })
const phonePubkey = spki.subarray(spki.length - 32).toString("base64")

const reader = new FrameReader()
let seq = 0
let socket

function onTlsConnected() {
	// Pinning: the server presents a P-256 leaf ISSUED BY the pinned
	// Ed25519 identity (Android can't handshake with an Ed25519 leaf).
	// Proof = leaf.verify(pinnedKey) + the chain carries the identity cert.
	const chain = socket.getPeerCertificate(true)
	if (!chain?.raw) throw new Error("no peer certificate")
	const leaf = new X509Certificate(chain.raw)
	const pinnedSpki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(boxPubkey, "base64")])
	const pinnedKey = createPublicKey({ key: pinnedSpki, format: "der", type: "spki" })
	let issuedByIdentity = false
	try {
		leaf.verify(pinnedKey)
		issuedByIdentity = true
	} catch {
		// not issued by the pinned identity
	}
	const chainHasIdentity = (() => {
		try {
			const deep = socket.getPeerCertificate(true)
			const all = [deep, ...(deep?.issuerCertificate ? [deep.issuerCertificate] : [])]
			return all.some((c) => {
				if (!c?.raw) return false
				const spkiDer = new X509Certificate(c.raw).publicKey.export({ type: "spki", format: "der" })
				return spkiDer.equals(pinnedSpki)
			})
		} catch {
			return false
		}
	})()
	if (!issuedByIdentity || !chainHasIdentity) {
		console.error("PINNING FAILED: certificate chain is not issued by the pinned identity — closing.")
		socket.destroy()
		process.exit(1)
	}
	console.log(
		`✔ pinned identity verified (leaf issued by pinned Ed25519, TLS to ${host}:${port}${socks5 ? ` via socks5 ${socks5}` : ""})`,
	)
	start()
}

function attach(s) {
	socket = s
	s.on("data", (chunk) => reader.feed(chunk))
	s.on("error", (err) => {
		console.error("socket error:", err.message)
		process.exit(1)
	})
}

async function openConnection() {
	if (socks5) {
		const [sh, sp] = socks5.split(":")
		console.log(`socks5 tunnel via ${sh}:${sp} → ${host}:${port}`)
		const raw = await socks5Tunnel(sh, Number(sp), host, port)
		attach(tlsConnect({ socket: raw, rejectUnauthorized: false, servername: host }, onTlsConnected))
	} else {
		attach(tlsConnect({ host, port, rejectUnauthorized: false }, onTlsConnected))
	}
}
void openConnection().catch((err) => {
	console.error("✘ connect failed:", err.message)
	process.exit(1)
})

function send(frame) {
	seq += 1
	socket.write(encodeFrame({ ...frame, seq }))
}

async function sendAndAwait(frame, expectedTypes, timeoutMs = 15_000) {
	const timer = setTimeout(() => fail(`timeout waiting for ${expectedTypes.join("/")}`), timeoutMs)
	send(frame)
	for (;;) {
		const res = await reader.next()
		if (expectedTypes.includes(res.t)) {
			clearTimeout(timer)
			return res
		}
		// Ignore out-of-band frames (event.push, pongs).
	}
}

function fail(message) {
	console.error("✘", message)
	socket.destroy()
	process.exit(1)
}

async function start() {
	const helloAck = await sendAndAwait(
		{ t: "hello", role: "phone", client: { name: "smoke-client", version: "0.0.1" } },
		["hello.ack", "hello.reject"],
	)
	if (helloAck.t !== "hello.ack") fail(`hello rejected: ${helloAck.reason}`)
	console.log("✔ hello")

	const authAck = await sendAndAwait({ t: "auth", phonePubkey, user, pin, label: "smoke-client" }, [
		"auth.ack",
		"hello.reject",
	])
	if (authAck.t !== "auth.ack") fail(`auth rejected: ${authAck.reason}`)
	console.log(`✔ auth (paired as ${authAck.user}, device ${authAck.deviceId})`)

	// Sync: walk the changefeed to completion (SPEC: truncated responses
	// advance the cursor past reported items only; loop until the state
	// entities appear), verifying the checksum on every batch.
	const crypto = await import("node:crypto")
	let cursors = {}
	let batches = 0
	let finalRes
	for (;;) {
		const syncRes = await sendAndAwait({ t: "sync.req", cursors }, ["sync.res"])
		const canonical = canonicalJson(syncRes.entities)
		const digest = crypto.createHash("sha256").update(canonical).digest("hex")
		if (digest !== syncRes.batchSha256) fail("sync checksum mismatch")
		batches += 1
		finalRes = syncRes
		cursors = nextCursors(cursors, syncRes)
		if (!syncRes.truncated) break
		if (batches > 100) fail("sync did not converge (100 batches)")
	}
	const entityNames = Object.keys(finalRes.entities).sort().join(", ")
	console.log(`✔ sync verified (sha256, ${batches} batch${batches === 1 ? "" : "es"}) — entities: ${entityNames}`)

	// Write: a todo through the pipe, then prove idempotency with a replay.
	const idem = randomUUID()
	const todoAck = await sendAndAwait(
		{ t: "write", op: "todo.create", payload: { title: "Pipe smoke todo", priority: "low" }, idemKey: idem },
		["write.ack"],
	)
	if (!todoAck.ok) fail(`todo.create failed: ${todoAck.error}`)
	const replayAck = await sendAndAwait(
		{ t: "write", op: "todo.create", payload: { title: "Pipe smoke todo", priority: "low" }, idemKey: idem },
		["write.ack"],
	)
	if (replayAck.ref?.id !== todoAck.ref?.id) fail("idempotent replay did not return the original ack")
	console.log(`✔ write todo.create (id ${todoAck.ref.id}) + idempotent replay`)

	// Chat: send + stream.
	const chatAck = await sendAndAwait(
		{ t: "write", op: "chat.send", payload: { content }, idemKey: randomUUID() },
		["write.ack"],
		20_000,
	)
	if (!chatAck.ok) fail(`chat.send failed: ${chatAck.error}`)
	console.log(`✔ chat.send (session ${chatAck.ref.sessionId}, run ${chatAck.ref.runId})`)

	send({ t: "stream.sub", sessionId: chatAck.ref.sessionId })
	let sawText = false
	const streamDeadline = setTimeout(() => fail("stream timeout"), 60_000)
	for (;;) {
		const frame = await reader.next()
		if (frame.t === "stream.chunk") {
			if (frame.event?.type === "text") sawText = true
		} else if (frame.t === "stream.end") {
			clearTimeout(streamDeadline)
			console.log(`✔ stream (${frame.status}, sawText=${sawText})`)
			break
		}
	}

	send({ t: "bye" })
	await new Promise((r) => setTimeout(r, 200))
	socket.end()
	console.log("✔ bye — pipe smoke complete")
	process.exit(0)
}

function nextCursors(cursors, res) {
	const out = { ...cursors }
	for (const [name, delta] of Object.entries(res.entities)) {
		if (delta.kind === "log") out[name] = delta.cursor
		else out[name] = delta.version
	}
	return out
}

// Canonical JSON per SPEC §5 (safe integers, sorted keys, literal UTF-8).
// LOOSE canonical per SPEC §5 (batch checksums use the loose digest — settings
// may carry floats like memoryContext.minScore). Safe integers → decimal, other
// finite numbers → JSON number literal.
function canonicalJson(value) {
	if (value === null || value === undefined) return "null"
	if (typeof value === "number") {
		if (Number.isSafeInteger(value)) return String(Object.is(value, -0) ? 0 : value)
		if (!Number.isFinite(value)) throw new Error("canonical: non-finite number")
		return JSON.stringify(value)
	}
	if (typeof value === "boolean" || typeof value === "string") return JSON.stringify(value)
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
	const keys = Object.keys(value).sort()
	return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`
}
