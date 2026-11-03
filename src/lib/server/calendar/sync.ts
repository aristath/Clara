import type { CalendarSyncStatus } from "@clara/shared"
import { join, resolve } from "node:path"
import { CLARA_DIR } from "../core/paths"
import { loadDeviceSettings } from "../core/settings"
import { agendaQuery, agendaQueryAsync } from "../core/agenda-engine"
import { acquireMcpPool } from "../integrations/mcp-pool"
import { callMCPToolByRawName } from "../integrations/mcp"
import { getEventHandle, notifyEventChange, type EventHandle } from "../events/store"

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
export interface SyncRemote {
	snapshot(uid: string): Promise<Snapshot>
	write(
		calendar: string,
		uid: string,
		version: string | null,
		components: string[],
	): Promise<{ version: string | null; components: string[] }>
}
interface Guard {
	directories: Record<string, string>
	files: string[]
}
interface Reply<T> {
	result: T
	error?: string
	guard: Guard
	changed: boolean
}
const guards = new Map<string, { directories: Record<string, string>; files: Set<string> }>()
const statePath = join(CLARA_DIR, "shared", "calendar-sync")
function receive<T>(reply: Reply<T>, path?: string): T {
	if (path) {
		const previous = guards.get(path) ?? { directories: {}, files: new Set<string>() }
		for (const file of reply.guard.files) previous.files.add(file)
		previous.directories = { ...reply.guard.directories, ...previous.directories }
		guards.set(path, previous)
	}
	if (reply.changed) notifyEventChange()
	if (reply.error) throw new Error(reply.error)
	return reply.result
}
export function calendarSyncConfig(): CalendarSyncConfig | null {
	return receive(agendaQuery<Reply<CalendarSyncConfig | null>>({ domain: "calendar-sync", op: "config" }))
}
/** MCP I/O stays in Core; the calendar owner decides and persists reconciliation. */
export async function syncCalendars(
	config: CalendarSyncConfig,
	remote: SyncRemote,
	options: { store?: EventHandle; path?: string; now?: () => number; signal?: AbortSignal } = {},
): Promise<string[]> {
	const store = options.store ?? getEventHandle(),
		path = resolve(options.path ?? statePath),
		errors: string[] = []
	for (const calendar of config.calendars) {
		if (options.signal?.aborted) break
		const request = async <T>(op: string, fields: Record<string, unknown> = {}) => {
			const retained = guards.get(path),
				item = fields.item as { guard: Guard } | undefined
			const guard = retained
				? { directories: retained.directories, files: item ? item.guard.files : [...retained.files] }
				: undefined
			const reply = await agendaQueryAsync<Reply<T>>({
				domain: "calendar-sync",
				op,
				directory: store.files.root,
				handle: store.files.handle,
				syncDirectory: path,
				calendar: calendar.uid,
				defaultCalendar: config.defaultCalendar,
				guard,
				...(options.now ? { now: options.now() } : {}),
				...fields,
			})
			if (item) item.guard = reply.guard
			return receive(reply, path)
		}
		try {
			const snapshot = await remote.snapshot(calendar.uid)
			if (options.signal?.aborted) break
			const scanned = await request<{ items: { uid: string; guard: Guard }[]; errors: string[] }>("scan", {
				snapshot,
			})
			errors.push(...scanned.errors.map((error) => `${calendar.name}: ${error}`))
			for (const item of scanned.items) {
				if (options.signal?.aborted) break
				try {
					const write = await request<{ version: string | null; components: string[] } | null>("step", {
						item,
						writable: snapshot.writable,
					})
					if (!write || options.signal?.aborted) continue
					const response = await remote.write(calendar.uid, item.uid, write.version, write.components)
					await request("ack", { item, write, response })
				} catch (error) {
					errors.push(
						`${calendar.name} / ${item.uid}: ${error instanceof Error ? error.message : String(error)}`,
					)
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
					const result = await callMCPToolByRawName(handle!, name, args, undefined, controller?.signal)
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
