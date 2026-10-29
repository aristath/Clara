import type { CalendarSyncStatus } from "@clara/shared"
import { createHash } from "node:crypto"
import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { CLARA_DIR } from "../core/paths"
import { loadDeviceSettings } from "../core/settings"
import { writeAtomicFile } from "../files/atomic"
import { acquireMcpPool } from "../integrations/mcp-pool"
import { callMCPToolByRawName } from "../integrations/mcp"
import { calendarConfig, calendarQuery } from "../events/engine"
import { getEventHandle, type EventHandle, type EventItem, type EventItemInput } from "../events/store"
import { readEventJson, type EventRecord } from "../events/records"
import { isRecord } from "../records"

export interface CalendarSyncConfig {
	server: string
	intervalMs: number
	calendars: { uid: string; name: string }[]
	defaultCalendar: string
}
interface RemoteEvent {
	uid: string
	version: string
	components: string[]
}
interface Snapshot {
	writable: boolean
	events: RemoteEvent[]
}
interface Decoded {
	uid: string
	modifiedAt: number
	event: EventItemInput | null
}
interface Link {
	localId: number | null
	localHash: string | null
	remoteVersion: string | null
	components: string[]
	remoteModifiedAt: number
	// Written before a create, so a restart cannot create another event.
	pending?: { event: EventItem | null; modifiedAt: number; components: string[] }
}
interface SyncState {
	calendars: Record<string, Record<string, Link>>
}
export interface SyncRemote {
	snapshot(uid: string): Promise<Snapshot>
	write(
		calendar: string,
		uid: string,
		version: string | null,
		components: string[],
	): Promise<{ version: string | null; components: string[] }>
}
const statePath = join(CLARA_DIR, "shared", "calendar-sync")
function content(item: EventItem | EventItemInput): EventItemInput {
	const { id: _id, revision: _revision, createdAt: _created, updatedAt: _updated, ...value } = item as EventRecord
	const metadata = { ...value.metadata }
	delete metadata.calendarSync
	return { ...value, metadata }
}
function hash(item: EventItem | null): string | null {
	if (!item) return null
	// Property insertion order differs between Go JSON and UI patches.
	function sorted(value: unknown): unknown {
		if (Array.isArray(value)) return value.map(sorted)
		if (!isRecord(value)) return value
		return Object.fromEntries(
			Object.keys(value)
				.sort()
				.map((key) => [key, sorted(value[key])]),
		)
	}
	return createHash("sha256")
		.update(JSON.stringify(sorted(content(item))))
		.digest("hex")
}
function reference(item: EventItem): { calendar: string; uid: string } | null {
	const value = item.metadata.calendarSync
	return isRecord(value) && typeof value.calendar === "string" && typeof value.uid === "string"
		? { calendar: value.calendar, uid: value.uid }
		: null
}
export function calendarSyncConfig(): CalendarSyncConfig | null {
	const value = calendarConfig().sync
	if (!value?.calendars.length) return null
	if (
		!value.server ||
		!Number.isSafeInteger(value.intervalMs) ||
		value.intervalMs < 1 ||
		!value.calendars.every((c) => c.uid && c.name) ||
		new Set(value.calendars.map((c) => c.uid)).size !== value.calendars.length ||
		!value.calendars.some((c) => c.uid === value.defaultCalendar)
	)
		throw new Error("Invalid calendar sync configuration")
	return value
}
function readState(root: string): SyncState {
	const state: SyncState = { calendars: Object.create(null) as SyncState["calendars"] }
	if (!existsSync(root)) return state
	for (const calendarDir of readdirSync(root)) {
		if (!/^[a-f0-9]{64}$/.test(calendarDir)) throw new Error("Invalid calendar sync folder")
		for (const name of readdirSync(join(root, calendarDir))) {
			if (!name.endsWith(".json")) continue
			const value = readEventJson(join(root, calendarDir, name), (value) => {
				if (
					!isRecord(value) ||
					typeof value.calendar !== "string" ||
					typeof value.uid !== "string" ||
					!isRecord(value.link)
				)
					throw new Error("Invalid calendar sync record")
				const link = value.link
				if (
					!(link.localId === null || (Number.isSafeInteger(link.localId) && Number(link.localId) > 0)) ||
					!(link.localHash === null || typeof link.localHash === "string") ||
					!(link.remoteVersion === null || typeof link.remoteVersion === "string") ||
					!Array.isArray(link.components) ||
					!link.components.every((c) => typeof c === "string") ||
					typeof link.remoteModifiedAt !== "number" ||
					!Number.isFinite(link.remoteModifiedAt) ||
					(link.pending !== undefined &&
						(!isRecord(link.pending) ||
							!Array.isArray(link.pending.components) ||
							!link.pending.components.every((c) => typeof c === "string") ||
							typeof link.pending.modifiedAt !== "number" ||
							!(link.pending.event === null || isRecord(link.pending.event))))
				)
					throw new Error("Invalid calendar sync link")
				return value as unknown as { calendar: string; uid: string; link: Link }
			})
			if (digest(value.calendar) !== calendarDir || `${digest(value.uid)}.json` !== name)
				throw new Error("Calendar sync record identity mismatch")
			const links = (state.calendars[value.calendar] ??= Object.create(null) as Record<string, Link>)
			links[value.uid] = value.link
		}
	}
	return state
}
function digest(value: string): string {
	return createHash("sha256").update(value).digest("hex")
}

/** One serialized pass. Complete snapshots only; a failed read never means deletion. */
export async function syncCalendars(
	config: CalendarSyncConfig,
	remote: SyncRemote,
	options: {
		store?: EventHandle
		path?: string
		now?: () => number
		signal?: AbortSignal
	} = {},
): Promise<string[]> {
	const store = options.store ?? getEventHandle(),
		path = options.path ?? statePath,
		now = options.now ?? Date.now
	const state = readState(path)
	const save = (calendar: string, uid: string) =>
		writeAtomicFile(
			join(path, digest(calendar), `${digest(uid)}.json`),
			JSON.stringify({ calendar, uid, link: state.calendars[calendar][uid] }, null, 2) + "\n",
		)
	const errors: string[] = []
	for (const calendar of config.calendars) {
		if (options.signal?.aborted) break
		try {
			const snapshot = await remote.snapshot(calendar.uid)
			if (
				typeof snapshot.writable !== "boolean" ||
				!Array.isArray(snapshot.events) ||
				snapshot.events.some(
					(e) =>
						!e.uid ||
						!e.version ||
						!Array.isArray(e.components) ||
						!e.components.every((c) => typeof c === "string"),
				) ||
				new Set(snapshot.events.map((e) => e.uid)).size !== snapshot.events.length
			)
				throw new Error("Incomplete Evolution snapshot")
			const remoteItems = new Map(snapshot.events.map((e) => [e.uid, e]))
			const links = (state.calendars[calendar.uid] ??= Object.create(null) as Record<string, Link>)
			// Strict snapshots refuse to interpret unreadable local records as deletions.
			const localItems = store.snapshotItems()
			const linkedIds = new Set(
				Object.values(state.calendars).flatMap((group) => Object.values(group).map((link) => link.localId)),
			)
			for (const item of localItems) {
				const ref = reference(item)
				if (ref?.calendar === calendar.uid && links[ref.uid]?.localId == null) {
					const link = (links[ref.uid] ??= {
						localId: item.id,
						localHash: null,
						remoteVersion: null,
						components: [],
						remoteModifiedAt: 0,
					})
					link.localId = item.id
				} else if (
					!ref &&
					calendar.uid ===
						(isRecord(item.metadata.calendarSync) && typeof item.metadata.calendarSync.calendar === "string"
							? item.metadata.calendarSync.calendar
							: config.defaultCalendar) &&
					!linkedIds.has(item.id)
				) {
					const uid = `clara-${item.id}-${createHash("sha256").update(store.files.root).digest("hex").slice(0, 16)}`
					const link = (links[uid] ??= {
						localId: item.id,
						localHash: null,
						remoteVersion: null,
						components: [],
						remoteModifiedAt: 0,
					})
					link.localId = item.id
				}
			}
			for (const event of snapshot.events)
				links[event.uid] ??= {
					localId: null,
					localHash: null,
					remoteVersion: null,
					components: [],
					remoteModifiedAt: 0,
				}
			for (const [uid, link] of Object.entries(links)) {
				if (options.signal?.aborted) break
				try {
					const source = remoteItems.get(uid)
					const current = link.localId === null ? null : store.files.get(link.localId)
					const localHash = hash(current)
					const localChanged = localHash !== link.localHash
					const remoteChanged = (source?.version ?? null) !== link.remoteVersion
					if (!localChanged && !remoteChanged && !link.pending) continue
					const decoded = source
						? await calendarQuery<Decoded>({ operation: "icalDecode", components: source.components })
						: null
					if (decoded && decoded.uid !== uid) throw new Error("Evolution event UID mismatch")
					const observedAt = now()
					const localAt =
						current?.updatedAt ??
						(link.localId === null ? 0 : (store.files.deletedAt(link.localId) ?? observedAt))
					// Providers do not expose deletion timestamps. Absence wins when first
					// observed unless a later local edit is already recorded.
					const remoteAt = decoded
						? decoded.modifiedAt || (remoteChanged ? observedAt : link.remoteModifiedAt)
						: observedAt
					let pull = remoteChanged && (!localChanged || remoteAt > localAt)
					if (link.pending) {
						// A write may have completed before its acknowledgement was saved.
						// Its UID and full desired payload survive process interruption.
						const ourWrite =
							remoteChanged &&
							(await calendarQuery<boolean>({
								operation: "icalWriteInProgress",
								components: source?.components ?? [],
								beforeComponents: link.components,
								desiredComponents: link.pending.components,
							}))
						if (localHash !== hash(link.pending.event)) {
							delete link.pending
							if (ourWrite) pull = false
						} else if (
							remoteChanged &&
							!ourWrite &&
							remoteAt > link.pending.modifiedAt &&
							source?.version !== link.remoteVersion
						)
							delete link.pending
						else pull = false
					}
					if (pull) {
						save(calendar.uid, uid)
						let applied: EventItem | null = null
						// No await between the final revision check and delete. updateItem has
						// an async normalization step, so supply an expected revision below.
						const event = decoded?.event ?? null
						if (event) {
							const metadata = { ...current?.metadata }
							for (const key of [
								"location",
								"status",
								"url",
								"organizer",
								"attendees",
								"reminderMinutesBefore",
							])
								delete metadata[key]
							const input = {
								...event,
								metadata: {
									...metadata,
									...event.metadata,
									calendarSync: { calendar: calendar.uid, uid },
								},
							}
							if (current) {
								const updated =
									hash({ ...input, id: current.id } as EventItem) === localHash
										? current
										: await store.updateItem(current.id, input, {
												expectedRevision: current.revision,
											})
								if (!updated) throw new Error("Local event changed during sync; retrying")
								link.localId = updated.id
								applied = updated
							} else {
								// Recover a create that committed before the state file was flushed.
								const existing = store
									.snapshotItems()
									.find((item) => isDeepStrictEqual(reference(item), { calendar: calendar.uid, uid }))
								applied = existing ?? (await store.createItem(input))
								link.localId = applied.id
							}
						} else if (current && !store.deleteItem(current.id, { expectedRevision: current.revision })) {
							throw new Error("Local event changed during sync; retrying")
						}
						link.localHash = hash(applied)
						link.remoteVersion = source?.version ?? null
						link.components = source?.components ?? []
						link.remoteModifiedAt = remoteAt
						delete link.pending
						save(calendar.uid, uid)
					} else if (snapshot.writable) {
						const pending = link.pending ?? {
							event: current,
							modifiedAt: localAt,
							components: current
								? await calendarQuery<string[]>({
										operation: "icalEncode",
										event: current,
										uid,
										components: source?.components ?? link.components,
										modifiedAt: localAt,
									})
								: [],
						}
						link.pending = pending
						save(calendar.uid, uid)
						// Do not publish a stale local snapshot after an async encode.
						if (hash(link.localId === null ? null : store.getItem(link.localId)) !== localHash) {
							delete link.pending
							save(calendar.uid, uid)
							throw new Error("Local event changed during sync; retrying")
						}
						const result = await remote.write(
							calendar.uid,
							uid,
							source?.version ?? null,
							pending.components,
						)
						if (
							!(result.version === null || typeof result.version === "string") ||
							!Array.isArray(result.components)
						)
							throw new Error("Invalid Evolution write response")
						// Save the exact local version written. Any edit during the remote call
						// remains different and is sent on the next pass.
						link.localHash = hash(pending.event)
						link.remoteVersion = result.version
						link.components = result.components
						link.remoteModifiedAt = pending.modifiedAt
						if (current) {
							await store.updateItem(
								current.id,
								{ metadata: { ...current.metadata, calendarSync: { calendar: calendar.uid, uid } } },
								{ expectedRevision: current.revision },
							)
						}
						delete link.pending
						save(calendar.uid, uid)
					} else if (localChanged) {
						throw new Error("Calendar is read-only; the local change has not been sent")
					}
				} catch (error) {
					errors.push(`${calendar.name} / ${uid}: ${error instanceof Error ? error.message : String(error)}`)
				}
			}
		} catch (error) {
			errors.push(`${calendar.name}: ${error instanceof Error ? error.message : String(error)}`)
		}
	}
	return errors
}

const status: CalendarSyncStatus = {
	running: false,
	lastAttemptAt: null,
	lastSuccessAt: null,
	errors: [],
	calendars: [],
}
let timer: ReturnType<typeof setTimeout> | undefined
let active: Promise<CalendarSyncStatus> | undefined
let stopped = true
let controller: AbortController | undefined
export function calendarSyncStatus(): CalendarSyncStatus {
	return structuredClone(status)
}
export function runCalendarSync(): Promise<CalendarSyncStatus> {
	if (active) return active
	active = (async () => {
		controller = new AbortController()
		status.running = true
		status.lastAttemptAt = Date.now()
		try {
			const config = calendarSyncConfig()
			status.calendars = config?.calendars ?? []
			if (!config) {
				status.errors = []
				status.running = false
				return calendarSyncStatus()
			}
			const servers = loadDeviceSettings().mcpServers
			if (!servers.some((server) => server.name === config.server))
				throw new Error(`Calendar MCP server ${config.server} is not configured`)
			const lease = await acquireMcpPool(servers, { waitForInitial: false })
			try {
				const handle = await lease.ensureConnected(config.server)
				if (!handle) throw new Error("Evolution MCP server is unavailable")
				for (const name of ["calendar_sync_snapshot", "calendar_sync_write"]) {
					if (!handle.tools.some((tool) => tool.name === name))
						throw new Error(
							`Evolution is missing ${name}; run scripts/evolution-calendar-mcp.py with the EDS Python interpreter`,
						)
				}
				async function call<T>(name: string, args: Record<string, unknown>): Promise<T> {
					const result = await callMCPToolByRawName(handle!, name, args)
					if (typeof result !== "string") throw new Error("Unexpected Evolution response")
					return JSON.parse(result) as T
				}
				status.errors = await syncCalendars(
					config,
					{
						snapshot: (uid) => call("calendar_sync_snapshot", { calendar_uid: uid }),
						write: (calendar, uid, version, components) =>
							call("calendar_sync_write", {
								calendar_uid: calendar,
								event_uid: uid,
								expected_version: version,
								components,
							}),
					},
					{ signal: controller.signal },
				)
				if (!status.errors.length && !controller.signal.aborted) status.lastSuccessAt = Date.now()
			} finally {
				await lease.release()
			}
		} catch (error) {
			status.errors = [error instanceof Error ? error.message : String(error)]
		} finally {
			status.running = false
		}
		return calendarSyncStatus()
	})().finally(() => {
		active = undefined
	})
	return active
}
export function startCalendarSync(): void {
	if (!stopped) return
	stopped = false
	async function tick() {
		await runCalendarSync()
		if (stopped) return
		let interval = 60_000
		try {
			interval = calendarSyncConfig()?.intervalMs ?? interval
		} catch {
			/* Visible in status; retry config. */
		}
		timer = setTimeout(() => void tick(), interval)
		timer.unref?.()
	}
	void tick()
}
export async function stopCalendarSync(): Promise<void> {
	stopped = true
	clearTimeout(timer)
	controller?.abort()
	await active
}
