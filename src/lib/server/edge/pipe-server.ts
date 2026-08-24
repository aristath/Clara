/**
 * Pipe server (M3) — the box side of the pipe: one TLS TCP port, the box's
 * device-key certificate, the @clara/pipe frame protocol, and the verb
 * dispatch (hello/auth/sync/write/stream/ping/bye).
 *
 * Connection lifecycle:
 *   hello → hello.ack → auth → auth.ack → ready (verbs) → bye/close
 * Everything before auth is discarded verb-wise; auth failures reject + drop.
 *
 * M3 scope: LAN-only rung (the phone connects to the box's LAN/UPnP/v6
 * endpoint). DHT + Tor rungs land in M5 (stubs in dht.ts / tor.ts).
 */

import { createServer as createTlsServer } from "node:tls"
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
	outSeq: number
	phase: "handshake" | "auth" | "ready"
	deviceUser: string | null
	devicePubkey: string | null
	connectedAt: number
	closing: boolean
}

function makeConnection(socket: Socket): ConnectionState {
	return {
		socket,
		parser: new FrameParser(),
		outSeq: 0,
		phase: "handshake",
		deviceUser: null,
		devicePubkey: null,
		connectedAt: Date.now(),
		closing: false,
	}
}

function sendFrame(conn: ConnectionState, frame: Omit<PipeFrame, "seq">): void {
	if (conn.closing) return
	try {
		conn.outSeq += 1
		// SAFETY: every call site passes a frame with `t`; encodeFrame re-validates.
		conn.socket.write(encodeFrame({ ...frame, seq: conn.outSeq } as PipeFrame))
	} catch (err) {
		conn.closing = true
		socketEnd(conn)
		void err
	}
}

function socketEnd(conn: ConnectionState): void {
	if (conn.closing) return
	conn.closing = true
	try {
		conn.socket.end()
	} catch {
		conn.socket.destroy()
	}
}

function drop(conn: ConnectionState, reason: string): void {
	try {
		sendFrame(conn, { t: "hello.reject", reason })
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
					void handleFrame(conn, frame)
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
		})
		socket.on("error", () => {
			conn.closing = true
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
	sendFrame(conn, { t: "hello.ack" })
}

async function handleAuth(conn: ConnectionState, frame: PipeFrame): Promise<void> {
	if (conn.phase !== "auth") {
		sendFrame(conn, { t: "hello.reject", reason: "auth_out_of_order" })
		return
	}
	const pubkey = typeof frame.phonePubkey === "string" ? frame.phonePubkey : null
	if (!pubkey) {
		drop(conn, "missing_pubkey")
		return
	}

	const devices = getAppHandle()
	const existing = devices.findDeviceByPubkey(pubkey)

	// Already paired: registry check is enough (the TLS handshake already
	// proved possession of the key via the pinned-certificate model).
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
			drop(conn, "invalid_pairing_token")
			return
		}
		const devicesStore = getAppHandle()
		const repaired = devicesStore.repairDevice(pubkey, label, userId)
		const deviceId = repaired ? null : devicesStore.registerDevice(pubkey, label, userId)
		if (deviceId === null && !repaired) {
			drop(conn, "registration_failed")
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
		drop(conn, "pairing_requires_user_and_pin")
		return
	}
	const login = await loginWithPin(user, pin)
	if (!login.ok) {
		drop(conn, "invalid_credentials")
		return
	}
	const devicesStore = getAppHandle()
	const repaired = devicesStore.repairDevice(pubkey, label, user)
	const deviceId = repaired ? null : devicesStore.registerDevice(pubkey, label, user)
	if (deviceId === null && !repaired) {
		drop(conn, "registration_failed")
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

function handleWrite(conn: ConnectionState, frame: PipeFrame): void {
	if (conn.phase !== "ready" || !conn.deviceUser) {
		sendFrame(conn, { t: "hello.reject", reason: "not_authenticated" })
		return
	}
	const op = frame.op as string
	const payload = (frame.payload ?? {}) as Record<string, unknown>
	const idemKey = typeof frame.idemKey === "string" ? frame.idemKey : ""
	const result = dispatchPipeWrite(conn.deviceUser, op as never, payload, idemKey)
	sendFrame(conn, {
		t: "write.ack",
		req: frame.seq,
		ok: result.ok,
		ref: result.ref,
		error: result.error,
		retryable: result.retryable,
	})
}

async function handleStreamSub(conn: ConnectionState, frame: PipeFrame): Promise<void> {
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
			if (conn.closing) {
				await reader.cancel().catch(() => undefined)
				break
			}
		}
	} catch {
		// Client vanished mid-relay.
	} finally {
		if (!conn.closing) {
			sendFrame(conn, { t: "stream.end", sessionId, status: run.status === "running" ? "done" : run.status })
		}
	}
}

export { startPipeServer }
