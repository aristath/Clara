/**
 * Pipe frame types (SPEC §4). Every frame on the wire is a JSON object of one
 * of these shapes. Request/response pairs correlate via `req` (the request's `seq`).
 * All numbers on the wire are safe integers (SPEC §5).
 */

export type PipeFrameType =
	| "hello"
	| "hello.ack"
	| "hello.reject"
	| "auth"
	| "auth.ack"
	| "auth.reject"
	| "sync.req"
	| "sync.res"
	| "write"
	| "write.ack"
	| "stream.sub"
	| "stream.chunk"
	| "stream.end"
	| "stream.reject"
	| "event.push"
	| "file.get"
	| "file.chunk"
	| "file.reject"
	| "ping"
	| "pong"
	| "bye"

export interface PipeFrame {
	/** Frame type. */
	t: PipeFrameType
	/** Sender-direction sequence number (safe integer, monotonically increasing per endpoint). */
	seq: number
	/** For response frames: the request's seq. */
	req?: number
	[key: string]: unknown
}

// ---------------------------------------------------------------------------
// Handshake
// ---------------------------------------------------------------------------

export interface HelloFrame extends PipeFrame {
	t: "hello"
	/** The box identifies as "box"; the phone as "phone". */
	role: "box" | "phone"
	client: { name: string; version: string }
}

export interface HelloAckFrame extends PipeFrame {
	t: "hello.ack"
}

export interface HelloRejectFrame extends PipeFrame {
	t: "hello.reject"
	reason: string
}

/**
 * Phone → box, right after `hello`. Three shapes:
 *  - already paired: `phonePubkey` alone (the box checks its registry);
 *  - QR pairing: `phonePubkey` + `pairingToken` (one-time token minted for
 *    the web session's user — see §8); the box pairs the device to that user;
 *  - legacy/manual pairing: `phonePubkey` + `user` + `pin`.
 */
export interface AuthFrame extends PipeFrame {
	t: "auth"
	phonePubkey: string // base64 32-byte Ed25519 public key
	user?: string
	pin?: string
	pairingToken?: string
	label?: string
}

export interface AuthAckFrame extends PipeFrame {
	t: "auth.ack"
	deviceId: string
	user: string
}

export interface AuthRejectFrame extends PipeFrame {
	t: "auth.reject"
	reason: string
}

// ---------------------------------------------------------------------------
// Sync (SPEC §6)
// ---------------------------------------------------------------------------

/**
 * Entity cursors. Log-class entities carry a dual cursor (SPEC §6): `id` is
 * the high-water mark for appends, `del` is the high-water mark for delete
 * tombstones (tombstones have their own monotonic sequence). State-class
 * entities use the box-computed version hash (hex string). `null`/absent =
 * "I have no state for this entity yet" (box sends the full baseline).
 */
export interface LogCursor {
	id: number
	del: number
}

export type SyncCursors = Record<string, LogCursor | string | null | undefined>

export interface SyncReqFrame extends PipeFrame {
	t: "sync.req"
	cursors: SyncCursors
}

/**
 * Log-class delta: rows added since the id cursor, tombstoned rows since the
 * del cursor. `cursor` is the committed dual cursor (advance both, atomically).
 */
export interface LogDelta {
	kind: "log"
	added: Record<string, unknown>[]
	deleted: number[]
	cursor: LogCursor
}

/** State-class delta: current version; snapshot present only when it changed. */
export interface StateDelta {
	kind: "state"
	version: string
	snapshot?: Record<string, unknown>[]
}

export type EntityDelta = LogDelta | StateDelta

export interface SyncResFrame extends PipeFrame {
	t: "sync.res"
	/** sha256 hex over canonicalJson(entities) — the app verifies before applying. */
	batchSha256: string
	entities: Record<string, EntityDelta>
	/** True when the batch cap truncated this response; re-request with the returned cursors. */
	truncated?: boolean
}

// ---------------------------------------------------------------------------
// Write (SPEC §7)
// ---------------------------------------------------------------------------

/** The v1 write ops the bridge dispatches into the core (SPEC §7). */
export const PIPE_WRITE_OPS = [
	"chat.send",
	"chat.steer",
	"message.react",
	"session.rename",
	"session.archive",
	"session.delete",
	"todo.create",
	"todo.update",
	"todo.delete",
	"event.create",
	"event.update",
	"event.delete",
] as const

export type PipeWriteOp = (typeof PIPE_WRITE_OPS)[number]

/**
 * App → box: an idempotent write. `idemKey` is a UUIDv4 the app generates per
 * logical write; the box dedupes for 24h and replays the original ack.
 */
export interface WriteFrame extends PipeFrame {
	t: "write"
	op: PipeWriteOp
	payload: Record<string, unknown>
	idemKey: string
}

export interface WriteAckFrame extends PipeFrame {
	t: "write.ack"
	ok: boolean
	/** On success: the created/referenced resource (e.g. {messageId, sessionId}). */
	ref?: Record<string, unknown>
	/** On failure: stable machine-readable reason. */
	error?: string
	/** True when the app should retry the same idemKey after a backoff. */
	retryable?: boolean
}

// ---------------------------------------------------------------------------
// Streaming (SPEC §8)
// ---------------------------------------------------------------------------

export interface StreamSubFrame extends PipeFrame {
	t: "stream.sub"
	sessionId: string
}

/**
 * Box → app, repeated while a run is active. Carries the same structured events
 * the core's SSE emits (text delta, tool call/result, steer split…). The shape
 * of `event` is the core's `ChatStreamEvent` (SPEC §8).
 */
export interface StreamChunkFrame extends PipeFrame {
	t: "stream.chunk"
	sessionId: string
	event: Record<string, unknown>
}

export interface StreamEndFrame extends PipeFrame {
	t: "stream.end"
	sessionId: string
	/** Terminal status from the core: "done" | "error" | "interrupted" | "cancelled". */
	status: string
}

export interface StreamRejectFrame extends PipeFrame {
	t: "stream.reject"
	sessionId: string
	reason: string
}

// ---------------------------------------------------------------------------
// Events (box → app, live-only liveness; never required for correctness)
// ---------------------------------------------------------------------------

export interface EventPushFrame extends PipeFrame {
	t: "event.push"
	type: "activity" | "run.status" | "edge.ready"
	data: Record<string, unknown>
}

// ---------------------------------------------------------------------------
// File (lazy asset fetch)
// ---------------------------------------------------------------------------

export interface FileGetFrame extends PipeFrame {
	t: "file.get"
	assetId: string
	/** Byte offset to resume from (0 for fresh fetch). */
	offset: number
}

export interface FileChunkFrame extends PipeFrame {
	t: "file.chunk"
	assetId: string
	offset: number
	/** base64-encoded chunk bytes (≤ 256 KiB of binary per chunk). */
	data: string
	/** True on the last chunk; carries the whole-file sha256 for verification. */
	final?: boolean
	fileSha256?: string
}

export interface FileRejectFrame extends PipeFrame {
	t: "file.reject"
	assetId: string
	reason: string
}

// ---------------------------------------------------------------------------
// Liveness / teardown
// ---------------------------------------------------------------------------

export interface PingFrame extends PipeFrame {
	t: "ping"
}

export interface PongFrame extends PipeFrame {
	t: "pong"
}

export interface ByeFrame extends PipeFrame {
	t: "bye"
}
