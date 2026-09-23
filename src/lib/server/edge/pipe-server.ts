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
import { createHash, createPublicKey, randomBytes, randomUUID, verify } from "node:crypto"
import { appendFileSync, createReadStream, statSync, type ReadStream } from "node:fs"
import { join } from "node:path"
import type { Socket } from "node:net"
import type { PipeFrame } from "@clara/pipe"
import { encodeFrame, FrameParser, PipeFrameError } from "@clara/pipe"
import type { SyncCursors } from "@clara/pipe"
import { parseChatStreamLine, type ChatStreamEvent } from "@clara/shared"
import { edgeDir, ensurePipeCert } from "./identity"
import { consumePairingToken } from "./pairing"
import { dispatchPipeWrite } from "./bridge"
import { dispatchPipeRpc } from "./rpc"
import { computeUserSync } from "$lib/server/sync/changelog"
import { getAppHandle } from "$lib/server/core/app-db/index"
import { runWithUserContext } from "$lib/server/core/users"
import { loginWithPin } from "$lib/server/core/auth"
import { getActiveOrRecentChatRun, getChatRun, streamChatRun } from "$lib/server/chat/run-state"
import { getChatSession } from "$lib/server/chat/sessions"
import { getAsset, getAssetPath } from "$lib/server/chat/assets"
import { openWorkspaceReadStream } from "$lib/server/files/workspace"
import { abortPipeUpload, appendPipeUpload, beginPipeUpload, cancelPipeUpload, UploadError } from "./uploads"
import { runWithSyncMutationOrigin, subscribeSyncAvailable } from "$lib/server/sync/change-signal"

export interface PipeServer {
	port: number
	close(): Promise<void>
}

export const PIPE_DEFAULT_PORT = 4100

interface ConnectionState {
	id: string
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
	activeStreams: Map<string, ReadableStreamDefaultReader<Uint8Array>>
	activeFiles: Map<number, ReadStream>
	activeUploads: Set<string>
}

function makeConnection(socket: Socket): ConnectionState {
	return {
		id: randomUUID(),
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
		activeStreams: new Map(),
		activeFiles: new Map(),
		activeUploads: new Set(),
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
	cancelActiveStreams(conn)
	cancelActiveFiles(conn)
	cancelActiveUploads(conn)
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

	const connections = new Set<ConnectionState>()
	const unsubscribeSync = subscribeSyncAvailable((signal) => {
		for (const conn of connections) {
			if (conn.phase !== "ready" || !conn.deviceUser || conn.closing) continue
			if (signal.userId !== null && signal.userId !== conn.deviceUser) continue
			if (signal.origin === conn.id) continue
			sendFrame(conn, {
				t: "event.push",
				type: "sync.available",
				data: { generation: signal.generation, entities: signal.entities },
			})
		}
	})
	const server = createTlsServer({ key: pipeCert.leafKeyPem, cert: chainPem }, (socket) => {
		socket.setNoDelay(true)
		socket.setKeepAlive(true, 30_000)
		logTlsEvent("handshake-ok", socket.remoteAddress)
		const conn = makeConnection(socket)
		connections.add(conn)
		socket.on("data", (chunk: Buffer) => {
			try {
				for (const frame of conn.parser.feed(new Uint8Array(chunk))) {
					// Preserve wire order. In particular, an asynchronous auth must
					// finish before any sync/write frame already waiting behind it.
					// Stream relays detach after subscription setup, so they never
					// block control frames such as chat.stop, ping, or bye.
					if (frame.t === "file.put.cancel" && conn.phase === "ready") {
						// A final voice-note chunk can spend minutes in local transcription.
						// Process its explicit cancellation out of band so it can abort that
						// work instead of waiting behind the request it needs to cancel.
						void handleFilePutCancel(conn, frame).catch(() => socketEnd(conn))
					} else {
						conn.inputChain = conn.inputChain
							.then(() => handleFrame(conn, frame))
							.catch(() => socketEnd(conn))
					}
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
			connections.delete(conn)
			conn.closing = true
			cancelActiveStreams(conn)
			cancelActiveFiles(conn)
			cancelActiveUploads(conn)
		})
		socket.on("error", () => {
			connections.delete(conn)
			conn.closing = true
			cancelActiveStreams(conn)
			cancelActiveFiles(conn)
			cancelActiveUploads(conn)
		})
	})
	server.on("tlsClientError", (err, socket) => {
		const code = (err as NodeJS.ErrnoException).code
		logTlsEvent("handshake-failure", socket.remoteAddress, `${err.message} [${code ?? "no-code"}]`)
	})

	return new Promise((resolve, reject) => {
		server.once("error", reject)
		// The Cloudflare proxy is the only client transport. Never expose the TLS
		// pipe directly on a LAN, WAN, or container interface.
		server.listen(port, "127.0.0.1", () => {
			server.removeListener("error", reject)
			resolve({
				port,
				close: () =>
					new Promise<void>((res) => {
						unsubscribeSync()
						for (const conn of connections) socketEnd(conn)
						connections.clear()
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
		case "file.get":
			return handleFileGet(conn, frame)
		case "file.cancel":
			handleFileCancel(conn, frame)
			return
		case "file.put":
			return handleFilePut(conn, frame)
		case "file.put.chunk":
			return handleFilePutChunk(conn, frame)
		case "file.put.cancel":
			return handleFilePutCancel(conn, frame)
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

async function handleFilePut(conn: ConnectionState, frame: PipeFrame): Promise<void> {
	if (!readyUser(conn, frame)) return
	try {
		const ack = await runWithUserContext(conn.deviceUser!, () =>
			beginPipeUpload(conn.deviceUser!, {
				uploadId: stringField(frame.uploadId),
				source: frame.source as "asset" | "workspace",
				path: typeof frame.path === "string" ? frame.path : undefined,
				filename: stringField(frame.filename),
				mimeType: stringField(frame.mimeType),
				sizeBytes: numberField(frame.sizeBytes),
				fileSha256: stringField(frame.fileSha256),
				overwrite: frame.overwrite === true,
				transcribeAudio: frame.transcribeAudio === true,
				transcriptionProfile:
					typeof frame.transcriptionProfile === "string"
						? (frame.transcriptionProfile as "voice_note" | "meeting")
						: undefined,
			}),
		)
		sendFrame(conn, { t: "file.put.ack", req: frame.seq, ...ack })
	} catch (err) {
		sendUploadReject(conn, frame, err)
	}
}

async function handleFilePutChunk(conn: ConnectionState, frame: PipeFrame): Promise<void> {
	if (!readyUser(conn, frame)) return
	const uploadId = stringField(frame.uploadId)
	const final = frame.final === true
	if (final) conn.activeUploads.add(uploadId)
	try {
		const encoded = stringField(frame.data)
		if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
			throw new UploadError("invalid_base64")
		}
		const data = Buffer.from(encoded, "base64")
		const ack = await runWithUserContext(conn.deviceUser!, () =>
			appendPipeUpload(conn.deviceUser!, uploadId, numberField(frame.offset), data, final),
		)
		sendFrame(conn, { t: "file.put.ack", req: frame.seq, ...ack })
	} catch (err) {
		sendUploadReject(conn, frame, err)
	} finally {
		if (final) conn.activeUploads.delete(uploadId)
	}
}

function cancelActiveUploads(conn: ConnectionState): void {
	if (!conn.deviceUser) return
	for (const uploadId of conn.activeUploads) abortPipeUpload(conn.deviceUser, uploadId)
	conn.activeUploads.clear()
}

async function handleFilePutCancel(conn: ConnectionState, frame: PipeFrame): Promise<void> {
	if (!readyUser(conn, frame)) return
	try {
		const ack = await cancelPipeUpload(conn.deviceUser!, stringField(frame.uploadId))
		sendFrame(conn, { t: "file.put.ack", req: frame.seq, ...ack })
	} catch (err) {
		sendUploadReject(conn, frame, err)
	}
}

function readyUser(conn: ConnectionState, frame: PipeFrame): boolean {
	if (conn.phase === "ready" && conn.deviceUser) return true
	sendFrame(conn, { t: "file.put.reject", req: frame.seq, reason: "not_authenticated" })
	return false
}

function sendUploadReject(conn: ConnectionState, frame: PipeFrame, err: unknown): void {
	const uploadId = typeof frame.uploadId === "string" ? frame.uploadId : undefined
	const reason = err instanceof UploadError ? err.reason : uploadFailureReason(err)
	const nextOffset = err instanceof UploadError ? err.nextOffset : undefined
	sendFrame(conn, { t: "file.put.reject", req: frame.seq, uploadId, reason, nextOffset })
}

function uploadFailureReason(err: unknown): string {
	const message = err instanceof Error ? err.message : ""
	if (/Destination already exists/i.test(message)) return "destination_exists"
	if (/managed by Clara/i.test(message)) return "protected_path"
	if (/unsupported|image/i.test(message)) return "unsupported_image"
	return "upload_failed"
}

function stringField(value: unknown): string {
	return typeof value === "string" ? value : ""
}

function numberField(value: unknown): number {
	return typeof value === "number" ? value : Number.NaN
}

const FILE_CHUNK_BYTES = 192 * 1024
const MAX_FILE_BYTES = 512 * 1024 * 1024
const MAX_ACTIVE_FILES = 2

interface FileSource {
	source: "asset" | "workspace"
	assetId?: string
	path?: string
	filename: string
	mimeType: string
	sizeBytes: number
	stream: ReadStream
}

function handleFileCancel(conn: ConnectionState, frame: PipeFrame): void {
	if (conn.phase !== "ready") return
	const targetReq = frame.targetReq
	if (!Number.isSafeInteger(targetReq)) return
	const stream = conn.activeFiles.get(targetReq as number)
	if (!stream) return
	conn.activeFiles.delete(targetReq as number)
	stream.destroy()
}

async function handleFileGet(conn: ConnectionState, frame: PipeFrame): Promise<void> {
	const source = frame.source === "workspace" ? "workspace" : frame.source === "asset" ? "asset" : null
	const identity = {
		...(source ? { source } : {}),
		...(typeof frame.assetId === "string" ? { assetId: frame.assetId } : {}),
		...(typeof frame.path === "string" ? { path: frame.path } : {}),
	}
	const reject = (reason: string) => sendFrame(conn, { t: "file.reject", req: frame.seq, ...identity, reason })
	if (conn.phase !== "ready" || !conn.deviceUser) {
		reject("not_authenticated")
		return
	}
	const offset = frame.offset
	if (!Number.isSafeInteger(offset) || (offset as number) < 0) {
		reject("invalid_offset")
		return
	}
	if (!source) {
		reject("invalid_source")
		return
	}
	if (conn.activeFiles.size >= MAX_ACTIVE_FILES) {
		reject("too_many_transfers")
		return
	}

	let file: FileSource
	try {
		file = await runWithUserContext(conn.deviceUser, async () => {
			if (source === "asset") {
				const assetId = typeof frame.assetId === "string" ? frame.assetId.trim() : ""
				const asset = assetId ? getAsset(assetId) : null
				const assetPath = assetId ? getAssetPath(assetId) : null
				if (!asset || !assetPath) throw new Error("asset_not_found")
				return {
					source,
					assetId,
					filename: asset.filename,
					mimeType: asset.mimeType,
					sizeBytes: asset.sizeBytes,
					stream: createReadStream(assetPath, { highWaterMark: FILE_CHUNK_BYTES }),
				}
			}
			const path = typeof frame.path === "string" ? frame.path : ""
			if (!path) throw new Error("path_required")
			const opened = await openWorkspaceReadStream(path)
			return {
				source,
				path,
				filename: opened.filename,
				mimeType: opened.mimeType,
				sizeBytes: opened.sizeBytes,
				stream: opened.stream,
			}
		})
	} catch (err) {
		reject(fileRejectReason(err))
		return
	}
	if (file.sizeBytes > MAX_FILE_BYTES) {
		file.stream.destroy()
		reject("file_too_large")
		return
	}
	if ((offset as number) > file.sizeBytes) {
		file.stream.destroy()
		reject("offset_out_of_range")
		return
	}

	conn.activeFiles.set(frame.seq, file.stream)
	void relayFile(conn, frame.seq, file, offset as number)
}

async function relayFile(
	conn: ConnectionState,
	requestSeq: number,
	file: FileSource,
	resumeOffset: number,
): Promise<void> {
	const hash = createHash("sha256")
	let position = 0
	let sentMetadata = false
	const identity = {
		source: file.source,
		...(file.assetId ? { assetId: file.assetId } : {}),
		...(file.path ? { path: file.path } : {}),
	}
	try {
		for await (const raw of file.stream) {
			if (conn.closing || conn.activeFiles.get(requestSeq) !== file.stream) return
			const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
			hash.update(chunk)
			const end = position + chunk.byteLength
			if (end > resumeOffset) {
				const start = Math.max(0, resumeOffset - position)
				const data = chunk.subarray(start)
				await sendFrameWithBackpressure(conn, {
					t: "file.chunk",
					req: requestSeq,
					...identity,
					offset: position + start,
					data: data.toString("base64"),
					...(!sentMetadata
						? { filename: file.filename, mimeType: file.mimeType, sizeBytes: file.sizeBytes }
						: {}),
				})
				sentMetadata = true
			}
			position = end
		}
		if (position !== file.sizeBytes) throw new Error("file_changed_during_transfer")
		if (!conn.closing && conn.activeFiles.get(requestSeq) === file.stream) {
			await sendFrameWithBackpressure(conn, {
				t: "file.chunk",
				req: requestSeq,
				...identity,
				offset: position,
				data: "",
				filename: file.filename,
				mimeType: file.mimeType,
				sizeBytes: file.sizeBytes,
				final: true,
				fileSha256: hash.digest("hex"),
			})
		}
	} catch (err) {
		if (!conn.closing && conn.activeFiles.get(requestSeq) === file.stream) {
			sendFrame(conn, { t: "file.reject", req: requestSeq, ...identity, reason: fileRejectReason(err) })
		}
	} finally {
		if (conn.activeFiles.get(requestSeq) === file.stream) conn.activeFiles.delete(requestSeq)
		file.stream.destroy()
	}
}

async function sendFrameWithBackpressure(conn: ConnectionState, frame: Omit<PipeFrame, "seq">): Promise<void> {
	if (conn.closing) throw new Error("connection_closed")
	conn.outSeq += 1
	const bytes = encodeFrame({ ...frame, seq: conn.outSeq } as PipeFrame)
	if (conn.socket.write(bytes)) return
	await new Promise<void>((resolve, reject) => {
		const cleanup = () => {
			conn.socket.off("drain", onDrain)
			conn.socket.off("error", onError)
			conn.socket.off("close", onClose)
		}
		const onDrain = () => {
			cleanup()
			resolve()
		}
		const onError = (err: Error) => {
			cleanup()
			reject(err)
		}
		const onClose = () => {
			cleanup()
			reject(new Error("connection_closed"))
		}
		conn.socket.once("drain", onDrain)
		conn.socket.once("error", onError)
		conn.socket.once("close", onClose)
	})
}

function fileRejectReason(err: unknown): string {
	const message = err instanceof Error ? err.message : "file_failed"
	if (/^(asset_not_found|path_required|file_changed_during_transfer)$/.test(message)) return message
	if (/not found|ENOENT/i.test(message)) return "file_not_found"
	if (/not a file/i.test(message)) return "not_a_file"
	if (/escapes|may not contain|must stay inside/i.test(message)) return "invalid_path"
	return "file_failed"
}

function cancelActiveFiles(conn: ConnectionState): void {
	for (const stream of conn.activeFiles.values()) stream.destroy()
	conn.activeFiles.clear()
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
	const pairingToken = typeof frame.pairingToken === "string" ? frame.pairingToken : null

	// Already paired: the fresh challenge signature above proved possession;
	// the registry now binds that key to its user. A scanned re-pair token is
	// still consumed and checked so every QR remains genuinely single-use.
	if (existing) {
		if (pairingToken) {
			const pairingUser = consumePairingToken(pairingToken)
			if (!pairingUser || pairingUser !== existing.user) {
				drop(conn, "invalid_pairing_token", "auth.reject")
				return
			}
		}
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
	const requestedBatchCap = frame.batchCap
	const batchCap =
		typeof requestedBatchCap === "number" && Number.isSafeInteger(requestedBatchCap) && requestedBatchCap > 0
			? Math.min(requestedBatchCap, 5000)
			: undefined
	const messageHistory = frame.messageHistory === "on-demand" ? "on-demand" : "all"
	const userId = conn.deviceUser
	try {
		const result = await runWithUserContext(userId, () =>
			computeUserSync(cursors, batchCap, undefined, conn.devicePubkey ?? undefined, messageHistory),
		)
		sendFrame(conn, {
			t: "sync.res",
			req: frame.seq,
			batchSha256: result.batchSha256,
			entities: result.entities,
			truncated: result.truncated,
		})
	} catch (err) {
		console.error("[clara-pipe] sync failed", {
			user: userId,
			error: err instanceof Error ? err.message : "sync_failed",
		})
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
	const result = await runWithSyncMutationOrigin(conn.id, () =>
		dispatchPipeWrite(conn.deviceUser!, op as never, payload, idemKey, conn.devicePubkey ?? undefined),
	)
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
	const requestedRunId = typeof frame.runId === "string" ? frame.runId : null
	const afterEventIndex =
		typeof frame.afterEventIndex === "number" &&
		Number.isSafeInteger(frame.afterEventIndex) &&
		frame.afterEventIndex >= 0
			? frame.afterEventIndex
			: -1
	if (!sessionId) {
		sendFrame(conn, {
			t: "stream.reject",
			req: frame.seq,
			sessionId: "",
			runId: requestedRunId ?? undefined,
			reason: "session_id_required",
		})
		return
	}
	const userId = conn.deviceUser
	// Active run first; otherwise the most recent COMPLETED run for the session
	// (kept in memory until cleanup) — the app always faces the race where its
	// chat.send run finishes before its stream.sub arrives, and reconnect
	// replay must cover it. Falls back to a reject if even the recent run was
	// cleaned up (the app then falls back to sync).
	const run = runWithUserContext(userId, () => {
		if (!getChatSession(sessionId)) return null
		if (requestedRunId) {
			const exact = getChatRun(requestedRunId, null)
			return exact?.sessionId === sessionId ? exact : null
		}
		return getActiveOrRecentChatRun(sessionId)
	})
	if (!run) {
		sendFrame(conn, {
			t: "stream.reject",
			req: frame.seq,
			sessionId,
			runId: requestedRunId ?? undefined,
			reason: requestedRunId ? "run_not_found" : "no_active_run",
		})
		return
	}

	// Relay the core's structured stream (NDJSON ChatStreamEvents) as
	// stream.chunk frames until the run ends, then stream.end with the
	// terminal status.
	const response = runWithUserContext(userId, () => streamChatRun(run, true, afterEventIndex))
	const reader = response.body?.getReader()
	if (!reader) {
		sendFrame(conn, { t: "stream.reject", req: frame.seq, sessionId, runId: run.id, reason: "stream_unavailable" })
		return
	}
	const previous = conn.activeStreams.get(run.id)
	if (previous) void previous.cancel().catch(() => undefined)
	conn.activeStreams.set(run.id, reader)
	const assistantMessageId = assistantMessageIdAtEventCursor(
		run.rootAssistantMessageId,
		run.assistantMessageId,
		run.streamEvents,
		afterEventIndex,
	)
	void relayStream(conn, reader, sessionId, run, assistantMessageId)
}

function cancelActiveStreams(conn: ConnectionState): void {
	const readers = [...conn.activeStreams.values()]
	conn.activeStreams.clear()
	for (const reader of readers) void reader.cancel().catch(() => undefined)
}

async function relayStream(
	conn: ConnectionState,
	reader: ReadableStreamDefaultReader<Uint8Array>,
	sessionId: string,
	run: ReturnType<typeof getChatRun> & {},
	initialAssistantMessageId: number,
): Promise<void> {
	const decoder = new TextDecoder()
	let buffer = ""
	let assistantMessageId = initialAssistantMessageId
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
					const eventIndex = event.eventIndex ?? 0
					sendFrame(conn, {
						t: "stream.chunk",
						sessionId,
						runId: run.id,
						assistantMessageId,
						eventIndex,
						event,
					})
					assistantMessageId = assistantMessageIdAfterRelayEvent(
						assistantMessageId,
						run.assistantMessageId,
						event,
					)
				}
			}
			if (conn.closing || conn.activeStreams.get(run.id) !== reader) {
				await reader.cancel().catch(() => undefined)
				break
			}
		}
	} catch {
		// Client vanished mid-relay.
	} finally {
		if (conn.activeStreams.get(run.id) === reader) conn.activeStreams.delete(run.id)
		if (!conn.closing && conn.activeStreams.get(run.id) === undefined) {
			sendFrame(conn, {
				t: "stream.end",
				sessionId,
				runId: run.id,
				assistantMessageId,
				status: run.status === "running" ? "done" : run.status,
			})
		}
	}
}

/** Reconstruct the assistant row already selected by events omitted from a cursor resume. */
export function assistantMessageIdAtEventCursor(
	rootAssistantMessageId: number,
	runAssistantMessageId: number,
	events: ChatStreamEvent[],
	afterEventIndex: number,
): number {
	let assistantMessageId = rootAssistantMessageId
	const lastSkippedIndex = Math.min(afterEventIndex, events.length - 1)
	for (let index = 0; index <= lastSkippedIndex; index += 1) {
		assistantMessageId = assistantMessageIdAfterRelayEvent(assistantMessageId, runAssistantMessageId, events[index])
	}
	return assistantMessageId
}

export function assistantMessageIdAfterRelayEvent(
	currentAssistantMessageId: number,
	runAssistantMessageId: number,
	event: ChatStreamEvent,
): number {
	if (event.type === "steer") return event.assistantMessageId
	if (event.type === "compaction_committed") return event.assistantMessageId ?? runAssistantMessageId
	if (event.type === "compact") return runAssistantMessageId
	return currentAssistantMessageId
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
