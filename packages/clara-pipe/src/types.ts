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
	| "rpc.req"
	| "rpc.res"
	| "stream.sub"
	| "stream.chunk"
	| "stream.end"
	| "stream.reject"
	| "event.push"
	| "file.get"
	| "file.cancel"
	| "file.chunk"
	| "file.reject"
	| "file.put"
	| "file.put.chunk"
	| "file.put.cancel"
	| "file.put.ack"
	| "file.put.reject"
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
	/** Fresh, per-connection 32-byte challenge (base64url). */
	authChallenge: string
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
	/** Ed25519 signature over the domain-separated auth challenge (§11). */
	signature: string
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
 * Entity cursors. Log-class entities carry a revision cursor (SPEC §6): `id` is
 * the high-water mark for appends, `del` is the high-water mark for delete
 * tombstones (tombstones have their own monotonic sequence). State-class
 * entities use the box-computed version hash (hex string). `null`/absent =
 * "I have no state for this entity yet" (box sends the full baseline).
 */
export interface LogCursor {
	id: number
	del: number
	/** Optional high-water mark for mutable-row revisions (messages and runs). */
	upd?: number
}

export type SyncCursors = Record<string, LogCursor | string | null | undefined>

export interface SyncReqFrame extends PipeFrame {
	t: "sync.req"
	cursors: SyncCursors
	/** Optional response row bound; the box clamps it to its supported range. */
	batchCap?: number
	/**
	 * A phone can keep historical transcripts as an on-demand cache instead of
	 * transferring every old message during first pairing. Existing clients
	 * omit this field and retain the complete-baseline behavior.
	 */
	messageHistory?: "all" | "on-demand"
}

/**
 * Log-class delta: rows added since the id cursor, current snapshots revised
 * since the upd cursor, and tombstoned rows since the del cursor. `cursor` is
 * committed atomically.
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

/** Idempotent mutations the bridge dispatches into the core (SPEC §7). */
export const PIPE_WRITE_OPS = [
	"chat.send",
	"chat.steer",
	"chat.stop",
	"message.react",
	"message.reaction.clear",
	"session.create",
	"session.rename",
	"session.agent",
	"session.voice",
	"session.archive",
	"session.delete",
	"session.clear",
	"session.replace",
	"session.compact",
	"todo.create",
	"todo.update",
	"todo.delete",
	"event.create",
	"event.update",
	"event.delete",
	"profile.update",
	"identity.update",
	"identity.restore",
	"skill.create",
	"skill.update",
	"skill.delete",
	"skill.reset",
	"settings.update",
	"status.update",
	"automation.rule.create",
	"automation.rule.update",
	"automation.rule.archive",
	"automation.rule.restore",
	"automation.run.approve",
	"automation.run.deny",
	"automation.run.cancel",
	"automation.event.batch",
	"automation.local.claim",
	"automation.local.release",
	"automation.local.run",
	"notification.ack",
	"phone.notification.upsert",
	"phone.notification.remove",
	"phone.notification.configure",
	"phone.notification.purge",
	"phone.notification.command.result",
	"phone.device.command.ack",
	"phone.device.command.result",
	"phone.accessibility.audit",
	"phone.accessibility.purge",
	"phone.calendar.configure",
	"phone.calendar.purge",
	"phone.calendar.event.upsert",
	"phone.calendar.event.remove",
	"phone.calendar.write.result",
	"phone.calendar.link",
	"phone.calendar.promote",
	"phone.calendar.demote",
	"phone.calendar.detach",
	"phone.calendar.move",
	"phone.calendar.conflict.resolve",
	"phone.contact.configure",
	"phone.contact.scan.begin",
	"phone.contact.batch",
	"phone.contact.changes",
	"phone.contact.scan.finish",
	"phone.contact.purge",
	"phone.context.configure",
	"phone.context.observe",
	"phone.context.place.upsert",
	"phone.context.place.remove",
	"phone.context.purge",
	"phone.health.configure",
	"phone.health.batch",
	"phone.health.purge",
	"file.mkdir",
	"file.create",
	"file.write",
	"file.rename",
	"file.delete",
	"memory.create",
	"memory.update",
	"memory.delete",
	"memory.reinforce",
	"device.revoke",
	"device.revokeAll",
	"chatEmbeddings.index",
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
// Authenticated request/response RPC
// ---------------------------------------------------------------------------

/**
 * Bounded reads plus privacy actions that must return an immediate result.
 * Privacy password payloads deliberately bypass the durable phone outbox so
 * plaintext passwords are never written to its database. Other durable
 * mutations stay on the idempotent write/outbox path above.
 */
export const PIPE_RPC_METHODS = [
	"profile.get",
	"identity.get",
	"identity.versions",
	"settings.get",
	"audio.inputs",
	"audio.outputs",
	"audio.voiceFocus",
	"audio.voiceStatus",
	"agents.list",
	"skills.list",
	"skills.get",
	"files.list",
	"files.read",
	"assets.list",
	"assets.get",
	"memory.stats",
	"memory.list",
	"memory.get",
	"diagnostics.get",
	"tools.list",
	"connect.status",
	"connect.devices",
	"health.get",
	"sessions.reactions",
	"sessions.messages",
	"sessions.private",
	"sessions.public",
	"sessions.unlock",
	"sessions.lock",
	"activity.list",
] as const

export type PipeRpcMethod = (typeof PIPE_RPC_METHODS)[number]

export interface RpcReqFrame extends PipeFrame {
	t: "rpc.req"
	method: PipeRpcMethod
	params: Record<string, unknown>
}

export interface RpcResFrame extends PipeFrame {
	t: "rpc.res"
	ok: boolean
	result?: unknown
	error?: string
}

// ---------------------------------------------------------------------------
// Streaming (SPEC §8)
// ---------------------------------------------------------------------------

export interface StreamSubFrame extends PipeFrame {
	t: "stream.sub"
	sessionId: string
	/** Exact run returned by chat.send. Omit only for legacy session-based recovery. */
	runId?: string
	/** Resume strictly after this stable zero-based run event index. */
	afterEventIndex?: number
}

/**
 * Box → app, repeated while a run is active. Carries the same structured events
 * the core's SSE emits (text delta, tool call/result, steer split…). The shape
 * of `event` is the core's `ChatStreamEvent` (SPEC §8).
 */
export interface StreamChunkFrame extends PipeFrame {
	t: "stream.chunk"
	sessionId: string
	runId: string
	/** Message row that owns this event, including across steer-created row splits. */
	assistantMessageId: number
	/** Stable zero-based position in the run stream. Replays reuse the same index. */
	eventIndex: number
	event: Record<string, unknown>
}

export interface StreamEndFrame extends PipeFrame {
	t: "stream.end"
	sessionId: string
	runId: string
	assistantMessageId: number
	/** Terminal status from the core: "done" | "error" | "interrupted" | "cancelled". */
	status: string
}

export interface StreamRejectFrame extends PipeFrame {
	t: "stream.reject"
	sessionId: string
	runId?: string
	reason: string
}

// ---------------------------------------------------------------------------
// Events (box → app, live-only liveness; never required for correctness)
// ---------------------------------------------------------------------------

export interface EventPushFrame extends PipeFrame {
	t: "event.push"
	type: "activity" | "run.status" | "edge.ready" | "sync.available"
	data: Record<string, unknown>
}

// ---------------------------------------------------------------------------
// File (lazy asset fetch)
// ---------------------------------------------------------------------------

export interface FileGetFrame extends PipeFrame {
	t: "file.get"
	/** Asset bytes are user-scoped; workspace paths are rooted beneath @/. */
	source: "asset" | "workspace"
	assetId?: string
	path?: string
	/** Byte offset to resume from (0 for fresh fetch). */
	offset: number
}

export interface FileCancelFrame extends PipeFrame {
	t: "file.cancel"
	/** Sequence number of the file.get whose stream is no longer wanted. */
	targetReq: number
}

export interface FileChunkFrame extends PipeFrame {
	t: "file.chunk"
	source: "asset" | "workspace"
	assetId?: string
	path?: string
	offset: number
	/** base64-encoded chunk bytes (≤ 256 KiB of binary per chunk). */
	data: string
	/** Stable transfer metadata, present on the first and final chunks. */
	filename?: string
	mimeType?: string
	sizeBytes?: number
	/** True on the last chunk; carries the whole-file sha256 for verification. */
	final?: boolean
	fileSha256?: string
}

export interface FileRejectFrame extends PipeFrame {
	t: "file.reject"
	source?: "asset" | "workspace"
	assetId?: string
	path?: string
	reason: string
}

export interface FilePutFrame extends PipeFrame {
	t: "file.put"
	uploadId: string
	source: "asset" | "workspace"
	path?: string
	filename: string
	mimeType: string
	sizeBytes: number
	fileSha256: string
	overwrite?: boolean
	/** Request private box-side speech transcription before verified workspace publication. */
	transcribeAudio?: boolean
	/** Select bounded short-form or chunked long-form transcription. Defaults to voice_note. */
	transcriptionProfile?: "voice_note" | "meeting"
}

export interface FilePutChunkFrame extends PipeFrame {
	t: "file.put.chunk"
	uploadId: string
	offset: number
	data: string
	final?: boolean
}

export interface FilePutCancelFrame extends PipeFrame {
	t: "file.put.cancel"
	uploadId: string
}

export interface FilePutAckFrame extends PipeFrame {
	t: "file.put.ack"
	uploadId: string
	nextOffset: number
	complete?: boolean
	cancelled?: boolean
	result?: Record<string, unknown>
}

export interface FilePutRejectFrame extends PipeFrame {
	t: "file.put.reject"
	uploadId?: string
	reason: string
	nextOffset?: number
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
