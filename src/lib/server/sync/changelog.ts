/**
 * Pipe sync changelog (SPEC §6) — the SQL implementation of the reference
 * semantics in @clara/pipe (packages/clara-pipe). The reference implementation
 * is the executable spec (vectors); this module is that same logic over the
 * real stores, with the row mappers enforcing the canonical-safe value rule
 * (strings, safe integers, booleans, null — SPEC §5):
 *
 * - JSON columns (todo tags/metadata/due_at, event at/metadata/recurrence)
 *   are emitted as canonical JSON STRINGS (like messages.content).
 * - REAL columns (todo sort_order) are emitted as strings.
 *
 * Log class: messages + runs, revision cursor {id, del, upd} (tombstones and
 * in-place updates come from sync triggers). State class: sessions, todos, events, identity,
 * settings (redacted), status, assets.
 */

import { canonicalJsonLoose, canonicalSha256HexLoose, logCursor, DEFAULT_BATCH_CAP } from "@clara/pipe"
import type { SyncCursors } from "@clara/pipe"
import { getSessionsHandle } from "$lib/server/core/user-db"
import type { AppHandle } from "$lib/server/core/app-db/index"
import { getAppHandle } from "$lib/server/core/app-db/index"
import { getTodoHandle } from "$lib/server/todos/store"
import type { TodoHandle } from "$lib/server/todos/store"
import { getEventHandle } from "$lib/server/events/store"
import type { EventHandle } from "$lib/server/events/store"
import { readClaraStatus } from "$lib/server/status/store"
import { loadSettings } from "$lib/server/core/settings"
import type { Settings } from "$lib/types/settings"
import { pendingMobileNotifications } from "$lib/server/notifications/store"
import { pendingPhoneNotificationCommands } from "$lib/server/phone-notifications/commands"
import { pendingPhoneDeviceCommands } from "$lib/server/phone-device/commands"
import { listPhoneCalendars } from "$lib/server/phone-calendar/store"
import { phoneCalendarLinksForSync } from "$lib/server/phone-calendar/sync"
import { listPhonePlaces, phoneContextPreferences } from "$lib/server/phone-context/store"
import { activeAutomationLocalGrant, type AutomationLocalGrant } from "$lib/server/automations/local-grants"
import { createAutomationStore } from "$lib/server/automations/store"
import { repairPendingChatTitles } from "$lib/server/chat/titles"
import { chatVoiceSettings } from "$lib/server/chat/voice-settings"
import { publicSessionPrivacy } from "$lib/server/chat/privacy"
import { SYSTEM_NOTIFICATIONS_SESSION_ID } from "$lib/server/notifications/constants"
import {
	AUTONOMY_SESSION_META_PATH,
	AUTONOMY_SESSION_META_VALUE,
	WORKER_SESSION_META_VALUE,
} from "$lib/server/chat/internal-sessions"

export interface SyncResult {
	entities: Record<string, unknown>
	batchSha256: string
	truncated: boolean
}

/** Injectable store handles (tests build temp DBs; production uses the globals). */
export interface SyncStores {
	userDb: ReturnType<typeof getSessionsHandle>
	appDb: AppHandle
	todoDb: TodoHandle
	eventDb: EventHandle
}

export function defaultStores(): SyncStores {
	return {
		userDb: getSessionsHandle(),
		appDb: getAppHandle(),
		todoDb: getTodoHandle(),
		eventDb: getEventHandle(),
	}
}

// ---------------------------------------------------------------------------
// Row mappers (canonical-safe output only — SPEC §5)
// ---------------------------------------------------------------------------

function jsonColumn(value: unknown): string | null {
	if (value === null || value === undefined) return null
	if (typeof value === "string") {
		// DB JSON columns are stored as text; canonicalize the parsed value (LOOSE —
		// user/LLM JSON may contain floats like 0.35, which the strict form forbids)
		// so whitespace/key-order differences never change the version.
		try {
			return canonicalJsonLoose(JSON.parse(value))
		} catch {
			return canonicalJsonLoose(value)
		}
	}
	return canonicalJsonLoose(value)
}

/** Automation wire rows are consumed as typed JSON, not encoded JSON text. */
function structuredJsonColumn(value: unknown): unknown {
	if (value === null || value === undefined) return null
	if (typeof value !== "string") return value
	try {
		return JSON.parse(value)
	} catch {
		return null
	}
}

function realColumn(value: unknown): string | null {
	if (value === null || value === undefined) return null
	if (typeof value === "number") return String(value)
	if (typeof value === "string") return value
	return null
}

/** messages: every column is TEXT/INTEGER — already canonical-safe. */
function mapMessage(row: Record<string, unknown>): Record<string, unknown> {
	return {
		id: row.id,
		session_id: row.session_id,
		role: row.role,
		content: row.content,
		created_at: row.created_at,
	}
}

function mapRun(row: Record<string, unknown>): Record<string, unknown> {
	return {
		rowid: row.rowid,
		id: row.id,
		title: row.title ?? null,
		ref_id: row.ref_id ?? null,
		status: row.status,
		summary: row.summary ?? null,
		error: row.error ?? null,
		created_at: row.created_at,
		updated_at: row.updated_at,
	}
}

function mapTodo(row: Record<string, unknown>): Record<string, unknown> {
	return {
		id: row.id,
		title: row.title,
		description: row.description,
		done: row.done,
		priority: row.priority,
		tags: jsonColumn(row.tags),
		due_at: jsonColumn(row.due_at),
		metadata: jsonColumn(row.metadata),
		sort_order: realColumn(row.sort_order),
		dependencies: jsonColumn(row.dependency_ids),
		created_at: row.created_at,
		updated_at: row.updated_at,
		completed_at: row.completed_at ?? null,
		archived_at: row.archived_at ?? null,
		recurrence: jsonColumn(row.recurrence),
		recurrence_series_id: row.recurrence_series_id ?? null,
		recurrence_parent_id: row.recurrence_parent_id ?? null,
		recurrence_index: row.recurrence_index ?? 0,
	}
}

function mapEvent(row: Record<string, unknown>): Record<string, unknown> {
	return {
		id: row.id,
		title: row.title,
		description: row.description,
		all_day: row.all_day,
		at: jsonColumn(row.at),
		duration: row.duration,
		recurrence: jsonColumn(row.recurrence),
		metadata: jsonColumn(row.metadata),
		created_at: row.created_at,
		updated_at: row.updated_at,
	}
}

function mapAutomationRule(
	row: Record<string, unknown>,
	grant: AutomationLocalGrant | null = null,
): Record<string, unknown> {
	return {
		id: row.id,
		name: row.name,
		enabled: row.enabled === 1,
		scope: row.device_pubkey == null ? "global" : "device",
		trigger: structuredJsonColumn(row.trigger_json),
		action: structuredJsonColumn(row.action_json),
		authority: row.authority,
		cooldown_ms: row.cooldown_ms,
		retention_days: row.retention_days,
		created_by: row.created_by,
		created_at: row.created_at,
		updated_at: row.updated_at,
		revision: row.revision,
		archived_at: row.archived_at ?? null,
		last_fired_at: row.last_fired_at ?? null,
		local_execution: grant
			? {
					grant_id: grant.id,
					rule_revision: grant.ruleRevision,
					rule_digest: grant.ruleDigest,
					issued_at: grant.issuedAt,
				}
			: null,
	}
}

function mapAutomationRun(row: Record<string, unknown>): Record<string, unknown> {
	return {
		id: row.id,
		rule_id: row.rule_id,
		rule_name: row.rule_name,
		rule_revision: row.rule_revision,
		scope: row.device_pubkey == null ? "global" : "device",
		trigger_event_id: row.trigger_event_id,
		trigger_kind: row.trigger_kind,
		trigger_payload: structuredJsonColumn(row.trigger_payload_json),
		action: structuredJsonColumn(row.action_json),
		authority: row.authority,
		status: row.status,
		created_at: row.created_at,
		completed_at: row.completed_at ?? null,
		result: structuredJsonColumn(row.result_json),
		error: row.error ?? null,
	}
}

// ---------------------------------------------------------------------------
// Log class
// ---------------------------------------------------------------------------

interface LogDeltaResult {
	added: Record<string, unknown>[]
	deleted: number[]
	cursor: { id: number; del: number; upd?: number }
}

interface SqlTombstone {
	seq: number
	id: number
}

function sqlDeleteDelta(
	db: SyncStores["userDb"]["db"],
	entity: "messages" | "runs",
	requestedCursor: number,
): { cursor: number; tombstones: SqlTombstone[] } {
	// Releases before the sequence-cursor repair accidentally persisted deleted
	// row ids here. A valid non-zero cursor must name a tombstone sequence for
	// this entity; otherwise replay all tombstones once. Deletes are idempotent.
	const cursorIsValid =
		requestedCursor === 0 ||
		db.prepare(`SELECT 1 FROM sync_deletes WHERE entity = ? AND seq = ?`).get(entity, requestedCursor) !== undefined
	const cursor = cursorIsValid ? requestedCursor : 0
	const tombstones = db
		.prepare(`SELECT seq, id FROM sync_deletes WHERE entity = ? AND seq > ? ORDER BY seq`)
		.all(entity, cursor) as SqlTombstone[]
	return { cursor, tombstones }
}

function logDeltaFromRows(
	cursor: { id: number; del: number },
	newIds: number[],
	rows: Map<number, Record<string, unknown>>,
	mapRow: (row: Record<string, unknown>) => Record<string, unknown>,
	tombstones: SqlTombstone[],
	budget: number,
): { delta: LogDeltaResult; truncated: boolean; used: number } {
	const take = newIds.slice(0, budget)
	const truncated = take.length < newIds.length
	const added = take.map((id) => mapRow(rows.get(id)!))
	const nextId = take.length ? take[take.length - 1] : truncated ? cursor.id : Math.max(cursor.id, ...newIds, 0)
	const nextDel = tombstones.length ? Math.max(cursor.del, ...tombstones.map((t) => t.seq)) : cursor.del
	return {
		delta: {
			added,
			deleted: tombstones.map((t) => t.id).sort((a, b) => a - b),
			cursor: { id: nextId, del: nextDel },
		},
		truncated,
		used: added.length,
	}
}

// ---------------------------------------------------------------------------
// State class
// ---------------------------------------------------------------------------

function rowKey(row: Record<string, unknown>): string {
	const id = row.id
	return typeof id === "string" ? id : typeof id === "number" ? String(id) : ""
}

function sessionRows(userDb: SyncStores["userDb"]): Record<string, unknown>[] {
	repairPendingChatTitles(userDb)
	const rows = userDb.db
		.prepare(
			`SELECT id, name, agent_id, created_at, updated_at, archived_at, meta
		          FROM sessions
		          WHERE id <> ?
		            AND COALESCE(json_extract(meta, '${AUTONOMY_SESSION_META_PATH}'), '') NOT IN ('${AUTONOMY_SESSION_META_VALUE}', '${WORKER_SESSION_META_VALUE}')`,
		)
		.all(SYSTEM_NOTIFICATIONS_SESSION_ID) as (Record<string, unknown> & {
		id: string
		name: string
		meta?: string | null
	})[]
	return rows.map(({ meta: _meta, ...row }) => {
		const privacy = publicSessionPrivacy({ id: row.id, name: row.name, meta: _meta })
		return {
			...row,
			...chatVoiceSettings({ id: row.id, meta: _meta, archived_at: row.archived_at as number | null }),
			name: privacy.name,
			private: privacy.private,
			locked: privacy.locked,
		}
	})
}

function automationRows(
	userDb: SyncStores["userDb"],
	devicePubkey?: string,
): { rules: Record<string, unknown>[]; runs: Record<string, unknown>[] } {
	if (!devicePubkey) return { rules: [], runs: [] }
	const existingTables = new Set(
		(
			userDb.db
				.prepare(
					`SELECT name FROM sqlite_master
					 WHERE type = 'table' AND name IN ('automation_rules', 'automation_runs')`,
				)
				.all() as { name: string }[]
		).map((row) => row.name),
	)
	if (!existingTables.has("automation_rules") || !existingTables.has("automation_runs")) {
		return { rules: [], runs: [] }
	}
	const rules = userDb.db
		.prepare(
			`SELECT * FROM automation_rules
			 WHERE device_pubkey IS NULL OR device_pubkey = ?
			 ORDER BY id`,
		)
		.all(devicePubkey) as Record<string, unknown>[]
	const runs = userDb.db
		.prepare(
			`SELECT * FROM automation_runs
			 WHERE device_pubkey IS NULL OR device_pubkey = ?
			 ORDER BY id`,
		)
		.all(devicePubkey) as Record<string, unknown>[]
	const store = createAutomationStore(userDb.db)
	return {
		rules: rules.map((row) => {
			const id = String(row.id)
			const rule = store.getRule(id)
			return mapAutomationRule(row, rule ? activeAutomationLocalGrant(userDb.db, rule) : null)
		}),
		runs: runs.map(mapAutomationRun),
	}
}

async function stateDelta(
	rows: Record<string, unknown>[],
	clientVersion: unknown,
): Promise<{ kind: "state"; version: string; snapshot?: Record<string, unknown>[] }> {
	const sorted = [...rows].sort((a, b) => rowKey(a).localeCompare(rowKey(b)))
	const version = await canonicalSha256HexLoose(sorted)
	if (typeof clientVersion === "string" && clientVersion === version) {
		return { kind: "state", version }
	}
	return { kind: "state", version, snapshot: sorted }
}

async function collectStateRows(
	stores: SyncStores,
	devicePubkey?: string,
): Promise<Record<string, Record<string, unknown>[]>> {
	const { userDb, appDb, todoDb, eventDb } = stores
	const settings = await loadSettings()
	const sessions = sessionRows(userDb)
	const assets = userDb.db
		.prepare(
			`SELECT id, storage_key, filename, mime_type, size_bytes, sha256, width, height, source, created_at FROM assets`,
		)
		.all() as Record<string, unknown>[]
	const todosRaw = todoDb.db
		.prepare(
			`SELECT t.*, (SELECT COALESCE(json_group_array(d.depends_on_id), '[]') FROM todo_dependencies d WHERE d.todo_id = t.id) AS dependency_ids
			 FROM todo_items t ORDER BY t.sort_order, t.id`,
		)
		.all() as Record<string, unknown>[]
	const events = eventDb.db.prepare(`SELECT * FROM event_items ORDER BY id`).all() as Record<string, unknown>[]
	const identityRows = (
		appDb.db
			.prepare(
				`SELECT i.key, i.version, i.content, i.updated_at FROM identity i
				 JOIN (SELECT key, MAX(version) AS max_version FROM identity GROUP BY key) m
				 ON i.key = m.key AND i.version = m.max_version ORDER BY i.key`,
			)
			.all() as Record<string, unknown>[]
	).map((row) => ({ id: row.key, ...row }))
	const status = readClaraStatus()
	const notifications = devicePubkey
		? pendingMobileNotifications(devicePubkey, Date.now(), userDb).map((row) => ({
				id: row.id,
				kind: row.kind,
				title: row.title,
				body: row.body,
				destination: row.destination,
				entity_id: row.entity_id,
				silent: row.silent === 1,
				created_at: row.created_at,
				expires_at: row.expires_at,
			}))
		: []
	const phoneCommands = devicePubkey ? pendingPhoneNotificationCommands(devicePubkey, Date.now(), userDb.db) : []
	const deviceCommands = devicePubkey ? pendingPhoneDeviceCommands(devicePubkey, Date.now(), userDb.db) : []
	const deviceCalendars = devicePubkey
		? listPhoneCalendars(devicePubkey, userDb.db).map(({ device_pubkey: _, ...calendar }) => ({
				id: calendar.provider_calendar_id,
				...calendar,
			}))
		: []
	const calendarLinks = devicePubkey
		? phoneCalendarLinksForSync(devicePubkey, userDb.db, eventDb).map(({ device_pubkey: _, ...link }) => link)
		: []
	const contextPreferences = devicePubkey
		? [{ id: "preferences", ...phoneContextPreferences(devicePubkey, userDb.db) }]
		: []
	const contextPlaces = devicePubkey ? listPhonePlaces(devicePubkey, userDb.db) : []
	const automations = automationRows(userDb, devicePubkey)
	const contextSummaries = (
		userDb.db
			.prepare(
				`SELECT m.session_id, m.id AS summary_message_id, m.created_at,
			        ms.hierarchy_level, COUNT(r.raw_message_id) AS source_message_count,
			        MAX(r.raw_message_id) AS covered_through_message_id
				 FROM session_context_state s
				 JOIN sessions chat_session ON chat_session.id = s.session_id
				 JOIN context_snapshot_items i ON i.snapshot_id = s.active_snapshot_id
			 JOIN messages m ON m.id = i.message_id AND m.kind = 'summary'
			 JOIN message_summaries ms ON ms.summary_message_id = m.id
				 JOIN summary_raw_sources r ON r.summary_message_id = m.id
				 WHERE COALESCE(json_extract(chat_session.meta, '${AUTONOMY_SESSION_META_PATH}'), '') NOT IN ('${AUTONOMY_SESSION_META_VALUE}', '${WORKER_SESSION_META_VALUE}')
				 GROUP BY m.session_id, m.id, m.created_at, ms.hierarchy_level`,
			)
			.all() as Record<string, unknown>[]
	).map((row) => ({ id: `${String(row.session_id)}:${String(row.summary_message_id)}`, ...row }))

	return {
		sessions,
		todos: todosRaw.map(mapTodo),
		events: events.map(mapEvent),
		identity: identityRows,
		settings: [redactedSettings(settings)],
		status: [{ id: "status", text: status.text, updated_at: status.updatedAt }],
		notifications,
		phoneCommands,
		deviceCommands,
		deviceCalendars,
		calendarLinks,
		contextPreferences,
		contextPlaces,
		automationRules: automations.rules,
		automationRuns: automations.runs,
		assets,
		contextSummaries,
	}
}

async function addStateEntities(
	entities: Record<string, unknown>,
	cursors: SyncCursors,
	stores: SyncStores,
	devicePubkey?: string,
): Promise<void> {
	const rowsByEntity = await collectStateRows(stores, devicePubkey)
	for (const entity of Object.keys(rowsByEntity)) {
		entities[entity] = await stateDelta(rowsByEntity[entity], cursors[entity])
	}
}

// ---------------------------------------------------------------------------
// Settings redaction (SPEC §6) — allowlist only; new keys default to NOT synced.
// ---------------------------------------------------------------------------

export function redactedSettings(settings: Settings): Record<string, unknown> {
	return {
		id: "settings",
		defaultModel: typeof settings.defaultModel === "string" ? settings.defaultModel : null,
		soulUpdate: isRecord(settings.soulUpdate) ? settings.soulUpdate : null,
		userPreferences: {
			contextSize: typeof settings.contextSize === "number" ? settings.contextSize : null,
			workspace: typeof settings.workspace === "string" ? settings.workspace : null,
			contextCompaction: isRecord(settings.contextCompaction) ? settings.contextCompaction : null,
			memoryContext: isRecord(settings.memoryContext) ? settings.memoryContext : null,
		},
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

// ---------------------------------------------------------------------------
// Main entry
// ---------------------------------------------------------------------------

export async function computeUserSync(
	cursors: SyncCursors,
	batchCap: number = DEFAULT_BATCH_CAP,
	stores: SyncStores = defaultStores(),
	devicePubkey?: string,
	messageHistory: "all" | "on-demand" = "all",
): Promise<SyncResult> {
	const { userDb } = stores
	const entities: Record<string, unknown> = {}

	// --- Log class ---------------------------------------------------------
	let remaining = batchCap

	// messages
	{
		const requestedCursor = logCursor(cursors.messages)
		if (messageHistory === "on-demand" && cursors.messages == null) {
			const messageHighWater =
				(
					userDb.db.prepare(`SELECT MAX(id) AS id FROM messages`).get() as {
						id: number | null
					}
				).id ?? 0
			const deleteHighWater =
				(
					userDb.db.prepare(`SELECT MAX(seq) AS seq FROM sync_deletes WHERE entity = 'messages'`).get() as {
						seq: number | null
					}
				).seq ?? 0
			const updateHighWater =
				(
					userDb.db.prepare(`SELECT MAX(seq) AS seq FROM sync_updates WHERE entity = 'messages'`).get() as {
						seq: number | null
					}
				).seq ?? 0
			entities.messages = {
				kind: "log",
				added: [],
				deleted: [],
				cursor: { id: messageHighWater, del: deleteHighWater, upd: updateHighWater },
			}
		} else {
			const deletes = sqlDeleteDelta(userDb.db, "messages", requestedCursor.del)
			const cursor = { ...requestedCursor, del: deletes.cursor }
			const appendHighWater =
				(
					userDb.db.prepare(`SELECT MAX(id) AS id FROM messages`).get() as {
						id: number | null
					}
				).id ?? cursor.id
			// Capture a stable update watermark before reading current rows. Updates at
			// or below it for rows beyond the append cursor are already represented by
			// those rows' current content, even when append paging delivers them later.
			const updateCursor = cursor.upd ?? 0
			const updateHighWater =
				(
					userDb.db.prepare(`SELECT MAX(seq) AS seq FROM sync_updates WHERE entity = 'messages'`).get() as {
						seq: number | null
					}
				).seq ?? updateCursor
			const rows = userDb.db
				.prepare(
					`SELECT m.* FROM messages m
					 JOIN sessions s ON s.id = m.session_id
					 WHERE m.id > ? AND m.session_id <> ? AND m.kind = 'raw' AND m.state = 'final'
					   AND COALESCE(json_extract(s.meta, '${AUTONOMY_SESSION_META_PATH}'), '') NOT IN ('${AUTONOMY_SESSION_META_VALUE}', '${WORKER_SESSION_META_VALUE}')
					 ORDER BY m.id`,
				)
				.all(cursor.id, SYSTEM_NOTIFICATIONS_SESSION_ID) as Record<string, unknown>[]
			const byId = new Map(rows.map((r) => [r.id as number, r]))
			const newIds = rows.map((r) => r.id as number)
			const { delta, truncated, used } = logDeltaFromRows(
				cursor,
				newIds,
				byId,
				mapMessage,
				deletes.tombstones,
				remaining,
			)
			if (!truncated) delta.cursor.id = Math.max(delta.cursor.id, appendHighWater)
			remaining -= used

			// Assistant rows are created before streaming and updated in place as the
			// response and structured tool parts arrive. Their numeric id therefore
			// cannot reveal revisions to an already-caught-up phone. The update cursor
			// reports those revisions as ordinary upserts. Events for ids beyond the
			// client's incoming append cursor are skipped: the append path sends those
			// rows with their current content, so replaying their entire update history
			// would only delay a fresh phone over the pipe.
			const updateEvents = userDb.db
				.prepare(
					`SELECT u.seq AS update_seq, m.id, m.session_id, m.role, m.content, m.created_at
					 FROM sync_updates u
					 JOIN messages m ON m.id = u.id
					 JOIN sessions s ON s.id = m.session_id
					 WHERE u.entity = 'messages' AND u.seq > ? AND u.seq <= ? AND m.id <= ?
					   AND m.session_id <> ?
					   AND m.kind = 'raw' AND m.state = 'final'
					   AND COALESCE(json_extract(s.meta, '${AUTONOMY_SESSION_META_PATH}'), '') NOT IN ('${AUTONOMY_SESSION_META_VALUE}', '${WORKER_SESSION_META_VALUE}')
				 ORDER BY u.seq
				 LIMIT ?`,
				)
				.all(
					updateCursor,
					updateHighWater,
					requestedCursor.id,
					SYSTEM_NOTIFICATIONS_SESSION_ID,
					remaining + 1,
				) as Record<string, unknown>[]
			const takenUpdates = updateEvents.slice(0, remaining)
			const updatesTruncated = takenUpdates.length < updateEvents.length
			const updatedRows = takenUpdates.map(mapMessage)
			const nextUpdateCursor =
				updatesTruncated && takenUpdates.length > 0
					? (takenUpdates[takenUpdates.length - 1].update_seq as number)
					: updatesTruncated
						? updateCursor
						: Math.max(updateCursor, updateHighWater)
			entities.messages = {
				kind: "log",
				...delta,
				added: [...delta.added, ...updatedRows],
				cursor: { ...delta.cursor, upd: nextUpdateCursor },
			}
			remaining -= takenUpdates.length
			if (truncated || updatesTruncated) {
				const runsCursor = logCursor(cursors.runs)
				entities.runs = {
					kind: "log",
					added: [],
					deleted: [],
					cursor: runsCursor,
				}
				await addStateEntities(entities, cursors, stores, devicePubkey)
				const batchSha256 = await canonicalSha256HexLoose(entities)
				return { entities, batchSha256, truncated: true }
			}
		}
	}

	// runs (hidden rowid is the cursor)
	{
		const requestedCursor = logCursor(cursors.runs)
		const deletes = sqlDeleteDelta(userDb.db, "runs", requestedCursor.del)
		const cursor = { ...requestedCursor, del: deletes.cursor }
		const appendHighWater =
			(
				userDb.db.prepare(`SELECT MAX(rowid) AS id FROM chat_run_records`).get() as {
					id: number | null
				}
			).id ?? cursor.id
		const updateCursor = cursor.upd ?? 0
		const updateHighWater =
			(
				userDb.db.prepare(`SELECT MAX(seq) AS seq FROM sync_updates WHERE entity = 'runs'`).get() as {
					seq: number | null
				}
			).seq ?? updateCursor
		const rows = userDb.db
			.prepare(
				`SELECT r.rowid, r.* FROM chat_run_records r
				 LEFT JOIN sessions s ON s.id = r.ref_id
				 WHERE r.rowid > ?
				   AND (s.id IS NULL
				     OR COALESCE(json_extract(s.meta, '${AUTONOMY_SESSION_META_PATH}'), '') NOT IN ('${AUTONOMY_SESSION_META_VALUE}', '${WORKER_SESSION_META_VALUE}'))
				 ORDER BY r.rowid`,
			)
			.all(cursor.id) as Record<string, unknown>[]
		const byId = new Map(rows.map((r) => [r.rowid as number, r]))
		const newIds = rows.map((r) => r.rowid as number)
		const { delta, truncated, used } = logDeltaFromRows(cursor, newIds, byId, mapRun, deletes.tombstones, remaining)
		if (!truncated) delta.cursor.id = Math.max(delta.cursor.id, appendHighWater)
		remaining -= used
		const updateEvents = userDb.db
			.prepare(
				`SELECT u.seq AS update_seq, r.rowid, r.*
				 FROM sync_updates u
				 JOIN chat_run_records r ON r.rowid = u.id
				 LEFT JOIN sessions s ON s.id = r.ref_id
				 WHERE u.entity = 'runs' AND u.seq > ? AND u.seq <= ? AND r.rowid <= ?
				   AND (s.id IS NULL
				     OR COALESCE(json_extract(s.meta, '${AUTONOMY_SESSION_META_PATH}'), '') NOT IN ('${AUTONOMY_SESSION_META_VALUE}', '${WORKER_SESSION_META_VALUE}'))
				 ORDER BY u.seq
				 LIMIT ?`,
			)
			.all(updateCursor, updateHighWater, requestedCursor.id, remaining + 1) as Record<string, unknown>[]
		const takenUpdates = updateEvents.slice(0, remaining)
		const updatesTruncated = takenUpdates.length < updateEvents.length
		const nextUpdateCursor =
			updatesTruncated && takenUpdates.length > 0
				? (takenUpdates[takenUpdates.length - 1].update_seq as number)
				: updatesTruncated
					? updateCursor
					: Math.max(updateCursor, updateHighWater)
		entities.runs = {
			kind: "log",
			...delta,
			added: [...delta.added, ...takenUpdates.map(mapRun)],
			cursor: { ...delta.cursor, upd: nextUpdateCursor },
		}
		if (truncated || updatesTruncated) {
			await addStateEntities(entities, cursors, stores, devicePubkey)
			const batchSha256 = await canonicalSha256HexLoose(entities)
			return { entities, batchSha256, truncated: true }
		}
	}

	// State remains current even while a large append-only history is paging.
	// Otherwise a fresh todo/event can be acknowledged yet remain invisible
	// until every historical message batch has crossed the pipe.
	await addStateEntities(entities, cursors, stores, devicePubkey)

	const batchSha256 = await canonicalSha256HexLoose(entities)
	return { entities, batchSha256, truncated: false }
}
