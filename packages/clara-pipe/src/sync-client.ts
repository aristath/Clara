/**
 * Client-side sync state machine (SPEC §6).
 *
 * Pure functions over a JSON-serializable `SyncState` — the app (Kotlin) and
 * any future web client own the state (persist it to the local mirror); this
 * module only builds requests and applies verified responses.
 *
 * Invariants:
 * - Cursors advance ONLY after a response whose batchSha256 verified.
 * - Applying the same response twice is a no-op (idempotent by construction).
 * - A checksum mismatch throws; the caller re-requests from the last good
 *   cursors (the state is not mutated before verification).
 */

import { canonicalSha256HexLoose } from "./canonical.ts"
import type { EntityDelta, SyncCursors, SyncReqFrame } from "./types.ts"

export interface SyncState {
	/** Last good cursor per entity. Log: number. State: version string. Absent = baseline. */
	cursors: SyncCursors
}

/** Sink the sync engine feeds applied data into (the local mirror writes). */
export interface SyncSink {
	/** Log-class rows added; rows carry an `id` field. Call in ascending id order. */
	onLogAdded(entity: string, rows: Record<string, unknown>[]): void
	/** Log-class ids deleted since the cursor. */
	onLogDeleted(entity: string, ids: number[]): void
	/** State-class full snapshot for an entity whose version changed. */
	onStateSnapshot(entity: string, version: string, snapshot: Record<string, unknown>[]): void
	/** State-class entity confirmed unchanged (version matches). */
	onStateUnchanged(entity: string, version: string): void
}

export function createSyncState(): SyncState {
	return { cursors: {} }
}

/** Build the next sync request from the state. */
export function buildSyncRequest(state: SyncState, seq: number): SyncReqFrame {
	return { t: "sync.req", seq, cursors: { ...state.cursors } }
}

/**
 * Verify + apply a sync response. Throws on checksum mismatch or malformed
 * entities. On success, mutates `state.cursors` to the response cursors and
 * feeds the sink.
 */
export async function applySyncResponse(
	state: SyncState,
	response: { batchSha256: string; entities: Record<string, EntityDelta>; truncated?: boolean },
	sink: SyncSink,
): Promise<void> {
	const expected = await canonicalSha256HexLoose(response.entities)
	if (expected !== response.batchSha256) {
		throw new Error(`sync checksum mismatch: got ${response.batchSha256}, expected ${expected}`)
	}

	const nextCursors: SyncCursors = { ...state.cursors }

	for (const [entity, delta] of Object.entries(response.entities)) {
		if (delta.kind === "log") {
			const c = delta.cursor
			if (
				typeof c !== "object" ||
				!Number.isSafeInteger(c.id) ||
				c.id < 0 ||
				!Number.isSafeInteger(c.del) ||
				c.del < 0 ||
				(c.upd !== undefined && (!Number.isSafeInteger(c.upd) || c.upd < 0))
			) {
				throw new Error(`sync: invalid log cursor for ${entity}`)
			}
			const sorted = [...delta.added].sort((a, b) => (a.id as number) - (b.id as number))
			if (sorted.length > 0) sink.onLogAdded(entity, sorted)
			const deleted = [...delta.deleted].sort((a, b) => a - b)
			if (deleted.length > 0) sink.onLogDeleted(entity, deleted)
			nextCursors[entity] = delta.cursor
		} else if (delta.kind === "state") {
			if (typeof delta.version !== "string" || delta.version.length === 0) {
				throw new Error(`sync: invalid state version for ${entity}`)
			}
			if (delta.snapshot === undefined) {
				sink.onStateUnchanged(entity, delta.version)
			} else {
				sink.onStateSnapshot(entity, delta.version, delta.snapshot)
			}
			nextCursors[entity] = delta.version
		} else {
			throw new Error(`sync: unknown delta kind for ${entity}`)
		}
	}

	state.cursors = nextCursors
}

/**
 * The one sync loop: request → apply until a non-truncated response arrives.
 * `send` is the transport callback (the app/edge supplies it). Returns the
 * number of sync.res frames applied.
 */
export async function syncUntilCatchedUp(
	state: SyncState,
	sink: SyncSink,
	send: (
		req: SyncReqFrame,
	) => Promise<{ batchSha256: string; entities: Record<string, EntityDelta>; truncated?: boolean }>,
	applySeq: () => number,
): Promise<number> {
	let applied = 0
	for (;;) {
		const req = buildSyncRequest(state, applySeq())
		const res = await send(req)
		await applySyncResponse(state, res, sink)
		applied += 1
		if (!res.truncated) return applied
	}
}
