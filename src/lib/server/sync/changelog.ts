import { getPhoneNotificationStore, type PhoneNotificationStore } from "../phone-notifications/persistence"
/**
 * Pipe sync changelog (SPEC §6) — the implementation of the reference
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
 * chat revisions and tombstones come from file records). State class: sessions, todos, events, identity,
 * settings (redacted), status, assets.
 */

import { canonicalJsonLoose, canonicalSha256HexLoose, logCursor, DEFAULT_BATCH_CAP } from "@clara/pipe"
import { readIdentity, type IdentityTarget } from "../core/identity"
import type { SyncCursors } from "@clara/pipe"
import { getUserStateHandle } from "$lib/server/core/user-db"
import type { AppHandle } from "$lib/server/core/app-store/index"
import { getAppHandle } from "$lib/server/core/app-store/index"
import { getTodoHandle } from "$lib/server/todos/store"
import type { TodoHandle } from "$lib/server/todos/store"
import { getEventHandle } from "$lib/server/events/store"
import type { EventHandle } from "$lib/server/events/store"
import { readClaraStatus } from "$lib/server/status/store"
import { loadSettings } from "$lib/server/core/settings"
import type { Settings } from "$lib/types/settings"
import {
	getNotificationStore,
	type NotificationStore,
	pendingMobileNotifications,
} from "$lib/server/notifications/store"
import { pendingPhoneNotificationCommands } from "$lib/server/phone-notifications/commands"
import { pendingPhoneDeviceCommands } from "$lib/server/phone-device/commands"
import { listPhoneCalendars } from "$lib/server/phone-calendar/store"
import { phoneCalendarLinksForSync } from "$lib/server/phone-calendar/sync"
import { listPhonePlaces, phoneContextPreferences } from "$lib/server/phone-context/store"
import { activeAutomationLocalGrant, type AutomationLocalGrant } from "$lib/server/automations/local-grants"
import { getAutomationStore, type AutomationStore } from "$lib/server/automations/store"
import { repairPendingChatTitles } from "$lib/server/chat/titles"
import { chatVoiceSettings } from "$lib/server/chat/voice-settings"
import { publicSessionPrivacy } from "$lib/server/chat/privacy"
import { SYSTEM_NOTIFICATIONS_SESSION_ID } from "$lib/server/notifications/constants"
import { isInternalSessionMetadata } from "$lib/server/chat/internal-sessions"
import { chatStore, type FileChatStore } from "$lib/server/chat/file-store"
import type { MarkdownChat } from "$lib/server/chat/markdown"
import { allChatRunRecords } from "$lib/server/observability/chat-run-history"
import { mediaCatalog } from "../chat/media-catalog"
import { reconcileChatSync } from "$lib/server/chat/file-sync"

export interface SyncResult {
	entities: Record<string, unknown>
	batchSha256: string
	truncated: boolean
}

/** Injectable store handles (tests build temp DBs; production uses the globals). */
export interface SyncStores {
	phoneNotifications?: PhoneNotificationStore
	userDb: ReturnType<typeof getUserStateHandle>
	appDb: AppHandle
	todoDb: TodoHandle
	eventDb: EventHandle
	notifications: NotificationStore
	automations?: AutomationStore
	chats: FileChatStore
}

export function defaultStores(): SyncStores {
	return {
		userDb: getUserStateHandle(),
		appDb: getAppHandle(),
		todoDb: getTodoHandle(),
		eventDb: getEventHandle(),
		notifications: getNotificationStore(),
		automations: getAutomationStore(),
		chats: chatStore(),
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

function sessionRows(files: FileChatStore): Record<string, unknown>[] {
	repairPendingChatTitles(files)
	return files
		.sessions()
		.filter((row) => row.id !== SYSTEM_NOTIFICATIONS_SESSION_ID && !isInternalSessionMetadata(row.meta))
		.map(({ meta, latest_message: _, ...row }) => {
			const privacy = publicSessionPrivacy({ ...row, meta })
			return {
				...row,
				...chatVoiceSettings({ ...row, meta }),
				name: privacy.name,
				private: privacy.private,
				locked: privacy.locked,
			}
		})
}

function automationRows(
	store: AutomationStore,
	devicePubkey?: string,
): { rules: Record<string, unknown>[]; runs: Record<string, unknown>[] } {
	if (!devicePubkey) return { rules: [], runs: [] }
	const rules = store
		.listRules({ archived: "all" })
		.filter((rule) => rule.devicePubkey === null || rule.devicePubkey === devicePubkey)
		.sort((a, b) => a.id.localeCompare(b.id))
	const runs = store.files
		.metadata("runs")
		.filter((row) => row.devicePubkey === null || row.devicePubkey === devicePubkey)
		.sort((a, b) => a.id.localeCompare(b.id))
		.map((row) => store.getRun(row.id)!)
	return {
		rules: rules.map((rule) =>
			mapAutomationRule(
				{
					id: rule.id,
					name: rule.name,
					enabled: rule.enabled ? 1 : 0,
					device_pubkey: rule.devicePubkey,
					trigger_json: rule.trigger,
					action_json: rule.action,
					authority: rule.authority,
					cooldown_ms: rule.cooldownMs,
					retention_days: rule.retentionDays,
					created_by: rule.createdBy,
					created_at: rule.createdAt,
					updated_at: rule.updatedAt,
					revision: rule.revision,
					archived_at: rule.archivedAt,
					last_fired_at: rule.lastFiredAt,
				},
				activeAutomationLocalGrant(store, rule),
			),
		),
		runs: runs.map((run) =>
			mapAutomationRun({
				id: run.id,
				rule_id: run.ruleId,
				rule_name: run.ruleName,
				rule_revision: run.ruleRevision,
				device_pubkey: run.devicePubkey,
				trigger_event_id: run.triggerEventId,
				trigger_kind: run.triggerKind,
				trigger_payload_json: run.triggerPayload,
				action_json: run.action,
				authority: run.authority,
				status: run.status,
				created_at: run.createdAt,
				completed_at: run.completedAt,
				result_json: run.result,
				error: run.error,
			}),
		),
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
	const { userDb, todoDb, eventDb } = stores
	const settings = await loadSettings()
	const sessions = sessionRows(stores.chats)
	const assets = mediaCatalog()
		.list()
		.map((record) => ({
			id: record.id,
			storage_key: record.storageKey,
			filename: record.filename,
			mime_type: record.mimeType,
			size_bytes: record.sizeBytes,
			sha256: record.sha256,
			width: record.width,
			height: record.height,
			source: record.source,
			created_at: record.createdAt,
		}))
	let todoRows: Record<string, unknown>[] | undefined
	try {
		todoRows = todoDb.snapshotItems().map((item) =>
			mapTodo({
				id: item.id,
				title: item.title,
				description: item.description,
				done: item.done ? 1 : 0,
				priority: item.priority,
				tags: JSON.stringify(item.tags),
				due_at: item.dueAt === null ? null : JSON.stringify(item.dueAt),
				metadata: JSON.stringify(item.metadata),
				sort_order: item.sortOrder,
				dependency_ids: JSON.stringify(item.dependencyIds),
				created_at: item.createdAt,
				updated_at: item.updatedAt,
				completed_at: item.completedAt,
				archived_at: item.archivedAt,
				recurrence: item.recurrence === null ? null : JSON.stringify(item.recurrence),
				recurrence_series_id: item.recurrenceSeriesId,
				recurrence_parent_id: item.recurrenceParentId,
				recurrence_index: item.recurrenceIndex,
			}),
		)
	} catch (error) {
		console.warn(
			"Todo sync deferred until a complete snapshot is readable:",
			error instanceof Error ? error.message : "storage unavailable",
		)
	}

	let eventRows: Record<string, unknown>[] | undefined
	let calendarLinks: Record<string, unknown>[] | undefined
	try {
		eventRows = eventDb.snapshotItems().map((item) =>
			mapEvent({
				id: item.id,
				title: item.title,
				description: item.description,
				all_day: item.allDay ? 1 : 0,
				metadata: JSON.stringify(item.metadata),
				at: JSON.stringify(item.at),
				duration: item.duration,
				recurrence: item.recurrence === null ? null : JSON.stringify(item.recurrence),
				created_at: item.createdAt,
				updated_at: item.updatedAt,
			}),
		)
		calendarLinks = devicePubkey
			? phoneCalendarLinksForSync(devicePubkey, userDb.db, eventDb).map(({ device_pubkey: _, ...link }) => link)
			: []
	} catch (error) {
		console.warn(
			"Calendar sync deferred until a complete snapshot is readable:",
			error instanceof Error ? error.message : "storage unavailable",
		)
		eventRows = undefined
		calendarLinks = undefined
	}
	let identityRows: Record<string, unknown>[] | undefined
	try {
		identityRows = (["soul", "user"] as IdentityTarget[]).flatMap((target) => {
			const revision = readIdentity(target)
			return revision
				? [
						{
							id: target,
							key: target,
							version: revision.version,
							content: revision.content,
							updated_at: revision.updatedAt,
						},
					]
				: []
		})
	} catch (error) {
		// Omit this entity so the phone keeps its last good snapshot; unrelated data still syncs.
		console.warn(
			"Identity sync deferred until its history is readable:",
			error instanceof Error ? error.message : String(error),
		)
	}
	const status = readClaraStatus()
	let notifications: Record<string, unknown>[] | undefined
	try {
		notifications = devicePubkey
			? pendingMobileNotifications(devicePubkey, Date.now(), stores.notifications).map((row) => ({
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
	} catch (error) {
		console.warn(
			"Notification sync deferred until the queue is readable:",
			error instanceof Error ? error.message : "storage unavailable",
		)
	}

	const phoneCommands = devicePubkey
		? pendingPhoneNotificationCommands(
				devicePubkey,
				Date.now(),
				stores.phoneNotifications ?? getPhoneNotificationStore(),
			)
		: []
	const deviceCommands = devicePubkey ? pendingPhoneDeviceCommands(devicePubkey, Date.now(), userDb.db) : []
	const deviceCalendars = devicePubkey
		? listPhoneCalendars(devicePubkey, userDb.db).map(({ device_pubkey: _, ...calendar }) => ({
				id: calendar.provider_calendar_id,
				...calendar,
			}))
		: []
	const contextPreferences = devicePubkey
		? [{ id: "preferences", ...phoneContextPreferences(devicePubkey, userDb.db) }]
		: []
	const contextPlaces = devicePubkey ? listPhonePlaces(devicePubkey, userDb.db) : []
	const automations = automationRows(stores.automations ?? getAutomationStore(), devicePubkey)
	const contextSummaries: Record<string, unknown>[] = []

	return {
		sessions,
		...(todoRows ? { todos: todoRows } : {}),
		...(eventRows ? { events: eventRows } : {}),
		...(identityRows ? { identity: identityRows } : {}),
		settings: [redactedSettings(settings)],
		status: [{ id: "status", text: status.text, updated_at: status.updatedAt }],
		...(notifications ? { notifications } : {}),
		phoneCommands,
		deviceCommands,
		deviceCalendars,
		...(calendarLinks ? { calendarLinks } : {}),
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
	const entities: Record<string, unknown> = {}
	const allChats = syncChats(stores.chats)
	const unreadableSessions = new Set(
		stores.chats
			.sessions()
			.filter((session) => session.history_error)
			.map((session) => session.id),
	)
	const visibleChats = allChats.filter(
		(chat) =>
			chat.metadata.id !== SYSTEM_NOTIFICATIONS_SESSION_ID &&
			!isInternalSessionMetadata(JSON.stringify(chat.metadata.meta)),
	)
	const messages = new Map(
		visibleChats.flatMap((chat) =>
			chat.messages
				.filter((m) => m.kind !== "summary" && m.state === "final")
				.map((m) => [m.id, mapMessage({ ...m, content: JSON.stringify(m.content) })] as const),
		),
	)
	const runs = new Map(
		allChatRunRecords(stores.chats.directory)
			.filter((run) => !run.refId || !isInternalSessionMetadata(stores.chats.session(run.refId)?.meta))
			.map((run) => [
				run.sequenceId,
				mapRun({
					rowid: run.sequenceId,
					id: run.id,
					title: run.title,
					ref_id: run.refId,
					status: run.status,
					summary: run.summary,
					error: run.error,
					created_at: run.createdAt,
					updated_at: run.updatedAt,
				}),
			]),
	)
	let remaining = Math.max(1, Math.floor(batchCap))
	let truncated = false
	for (const [entity, rows] of [
		["messages", messages],
		["runs", runs],
	] as const) {
		const requested = logCursor(cursors[entity])
		const appendHighWater =
			entity === "messages"
				? allChats.reduce(
						(maximum, chat) =>
							chat.messages.reduce((value, message) => Math.max(value, message.id), maximum),
						0,
					)
				: allChatRunRecords(stores.chats.directory).reduce(
						(maximum, run) => Math.max(maximum, run.sequenceId),
						0,
					)
		const index = reconcileChatSync(
			stores.chats.directory,
			entity,
			rows,
			appendHighWater,
			entity === "messages" ? unreadableSessions : undefined,
		)
		if (entity === "messages" && messageHistory === "on-demand" && cursors.messages == null) {
			entities[entity] = {
				kind: "log",
				added: [],
				deleted: [],
				cursor: { id: index.highWater, del: index.sequence, upd: index.sequence },
			}
			continue
		}
		if (truncated) {
			entities[entity] = { kind: "log", added: [], deleted: [], cursor: requested }
			continue
		}
		const newIds = [...rows.keys()].filter((id) => id > requested.id).sort((a, b) => a - b)
		const deleteCursor =
			requested.del === 0 ||
			requested.del === index.sequence ||
			index.deletes.some((event) => event.seq === requested.del) ||
			index.updates.some((event) => event.seq === requested.del)
				? requested.del
				: 0
		const deleted = index.deletes.filter((event) => event.seq > deleteCursor && !rows.has(event.id))
		const result = logDeltaFromRows(
			{ ...requested, del: deleteCursor },
			newIds,
			rows,
			(row) => row,
			deleted,
			remaining,
		)
		remaining -= result.used
		if (!result.truncated) result.delta.cursor.id = Math.max(requested.id, index.highWater)
		const revisions = index.updates.filter(
			(event) => event.seq > (requested.upd ?? 0) && event.id <= requested.id && rows.has(event.id),
		)
		const taken = revisions.slice(0, remaining)
		const updatesTruncated = taken.length < revisions.length
		const upd = updatesTruncated
			? (taken.at(-1)?.seq ?? requested.upd ?? 0)
			: Math.max(requested.upd ?? 0, index.sequence)
		entities[entity] = {
			kind: "log",
			...result.delta,
			added: [...result.delta.added, ...taken.map((event) => rows.get(event.id)!)],
			cursor: { ...result.delta.cursor, del: Math.max(result.delta.cursor.del, index.sequence), upd },
		}
		remaining -= taken.length
		truncated ||= result.truncated || updatesTruncated
	}
	await addStateEntities(entities, cursors, stores, devicePubkey)
	return { entities, batchSha256: await canonicalSha256HexLoose(entities), truncated }
}

// Keep the projection needed by sync, not another persistence layer. External edits
// change fingerprints; unchanged conversations need no disk read or transcript clone.
const syncChatCache = new WeakMap<FileChatStore, Map<string, { fingerprint: string; chat: MarkdownChat }>>()
function syncChats(files: FileChatStore): MarkdownChat[] {
	let cache = syncChatCache.get(files)
	if (!cache) {
		cache = new Map()
		syncChatCache.set(files, cache)
	}
	const sessions = new Map(files.sessions().map((session) => [session.id, session]))
	const chats: MarkdownChat[] = []
	for (const { id, fingerprint } of files.archiveEntries()) {
		if (sessions.get(id)?.history_error) continue
		let entry = cache.get(id)
		if (entry?.fingerprint !== fingerprint) {
			const chat = files.readArchive(id)
			if (!chat) continue
			entry = { fingerprint, chat }
			cache.set(id, entry)
		}
		chats.push(entry.chat)
	}
	for (const id of cache.keys()) if (!sessions.has(id) || sessions.get(id)?.history_error) cache.delete(id)
	return chats
}
