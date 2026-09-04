/**
 * Reference changelog implementation (SPEC §6).
 *
 * This is the executable spec: it computes sync deltas from in-memory tables
 * exactly as the box's `POST /api/sync` must compute them from SQLite (M2), and
 * the Kotlin app's tests replay the same vectors. The M2 server implementation
 * is this module with the Map lookups swapped for SQL — no semantics change.
 *
 * Entity classes (SPEC §6):
 * - Log class: append-only with ids. Dual cursor (SPEC §6): `id` is the
 *   high-water mark for appends; `del` is the high-water mark for delete
 *   tombstones, which carry their own monotonic sequence (the `sync_deletes`
 *   table's rowid in M2). Deletes are recorded in that small append-only
 *   table when the core deletes a row — explicit, exactly-once reporting,
 *   no range-scan guesswork, works for any id.
 * - State class: small mutable tables. Version = sha256 over canonicalJson of
 *   the sorted rows. Client sends its version back; box includes the full
 *   snapshot only when the version differs.
 */

import { canonicalSha256HexLoose } from "./canonical.ts"
import type { EntityDelta, LogCursor, LogDelta, StateDelta, SyncCursors } from "./types.ts"

/** Default max rows added across all log-class entities in one response (SPEC §6). */
export const DEFAULT_BATCH_CAP = 500

/** A delete tombstone: the log id plus its own monotonic sequence number. */
export interface Tombstone {
	seq: number
	id: number
}

/** An in-memory stand-in for the box's stores, keyed by entity name. */
export interface MemoryStore {
	/** Log-class entities: rows keyed by numeric id (ids need not be dense). */
	log: Record<string, Map<number, Record<string, unknown>>>
	/** State-class entities: flat row lists. */
	state: Record<string, Record<string, unknown>[]>
	/** Log-class delete tombstones, append-only (SPEC §6). */
	tombstones: Record<string, Tombstone[]>
}

export interface ChangelogResult {
	entities: Record<string, EntityDelta>
	/** sha256 hex over canonicalJson(entities). */
	batchSha256: string
	/** True when the batch cap truncated the response; cursors stop at the last included row. */
	truncated: boolean
}

/** The v1 entity roster (SPEC §6). The M2 endpoint accepts only these names. */
export const LOG_ENTITIES = ["messages", "runs"] as const
export const STATE_ENTITIES = ["sessions", "todos", "events", "identity", "settings", "status", "assets"] as const
export const PIPE_ENTITIES = [...LOG_ENTITIES, ...STATE_ENTITIES] as const

export type PipeEntity = (typeof PIPE_ENTITIES)[number]

export function isLogEntity(entity: string): boolean {
	return (LOG_ENTITIES as readonly string[]).includes(entity)
}

export function isStateEntity(entity: string): boolean {
	return (STATE_ENTITIES as readonly string[]).includes(entity)
}

/**
 * Compute the changelog for the given cursors. Unknown entity names in
 * `cursors` are ignored (forward compatibility: an older box serving a newer
 * app simply omits entities it doesn't have).
 */
export async function computeChangelog(
	store: MemoryStore,
	cursors: SyncCursors,
	batchCap: number = DEFAULT_BATCH_CAP,
): Promise<ChangelogResult> {
	const entities: Record<string, EntityDelta> = {}

	// --- Log class -----------------------------------------------------------
	// The batch cap limits total `added` rows across all log entities. The cursor
	// advances only past what was fully reported, so a truncated response resumes
	// exactly where it stopped (SPEC §6, "resumability").
	let addedSoFar = 0
	let truncated = false

	for (const entity of LOG_ENTITIES) {
		const rows = store.log[entity]
		const cursor = logCursor(cursors[entity])
		const allIds = rows ? Array.from(rows.keys()) : []
		const maxId = allIds.length ? Math.max(...allIds) : cursor.id
		const tombstones = (store.tombstones[entity] ?? []).filter((t) => t.seq > cursor.del)

		if (truncated) {
			// A previous entity used the whole budget: emit nothing, cursor stays.
			entities[entity] = {
				kind: "log",
				added: [],
				deleted: [],
				cursor: logCursorWithRevision(cursor.id, cursor.del, cursor.upd),
			} satisfies LogDelta
			continue
		}

		// Adds are budgeted; tombstones are always reported in full (tiny at
		// personal scale, and the del cursor makes re-reporting impossible).
		const newIds = allIds.filter((id) => id > cursor.id).sort((a, b) => a - b)
		const budget = batchCap - addedSoFar
		const take = newIds.slice(0, budget)
		truncated = take.length < newIds.length
		const added = take.map((id) => rows.get(id)!)

		const nextIdCursor = take.length ? take[take.length - 1] : truncated ? cursor.id : Math.max(cursor.id, maxId)
		const nextDelCursor = tombstones.length ? Math.max(...tombstones.map((t) => t.seq)) : cursor.del

		entities[entity] = {
			kind: "log",
			added,
			deleted: tombstones.map((t) => t.id).sort((a, b) => a - b),
			cursor: logCursorWithRevision(nextIdCursor, nextDelCursor, cursor.upd),
		} satisfies LogDelta
		addedSoFar += added.length
	}

	// --- State class ---------------------------------------------------------
	for (const entity of STATE_ENTITIES) {
		const rows = store.state[entity] ?? []
		const version = await stateVersion(rows)
		const clientVersion = typeof cursors[entity] === "string" ? cursors[entity] : null
		const delta: StateDelta = { kind: "state", version }
		if (clientVersion !== version) delta.snapshot = rows
		entities[entity] = delta
	}

	const batchSha256 = await canonicalSha256HexLoose(entities)
	return { entities, batchSha256, truncated }
}

function logCursorWithRevision(id: number, del: number, upd: number | undefined): LogCursor {
	return upd === undefined ? { id, del } : { id, del, upd }
}

/** Parse a log-entity revision cursor; absent/null → {id:0, del:0}. */
export function logCursor(cursor: LogCursor | string | null | undefined): LogCursor {
	if (cursor && typeof cursor === "object") {
		const id = typeof cursor.id === "number" && Number.isSafeInteger(cursor.id) && cursor.id >= 0 ? cursor.id : 0
		const del =
			typeof cursor.del === "number" && Number.isSafeInteger(cursor.del) && cursor.del >= 0 ? cursor.del : 0
		const upd =
			typeof cursor.upd === "number" && Number.isSafeInteger(cursor.upd) && cursor.upd >= 0
				? cursor.upd
				: undefined
		return logCursorWithRevision(id, del, upd)
	}
	return { id: 0, del: 0 }
}

/** sha256 over canonicalJson of the rows sorted by their `id` field. */
export async function stateVersion(rows: Record<string, unknown>[]): Promise<string> {
	const sorted = [...rows].sort((a, b) => rowKey(a).localeCompare(rowKey(b)))
	return canonicalSha256HexLoose(sorted)
}

/** Deterministic string key for a row's id (v1 rows carry string or safe-integer ids). */
function rowKey(row: Record<string, unknown>): string {
	const id = row.id
	return typeof id === "string" ? id : typeof id === "number" ? String(id) : ""
}
