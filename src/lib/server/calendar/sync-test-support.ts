// Disposable predecessor driver for sync.test.ts. Never imported by the app.
import { resolve } from "node:path"
import { agendaQueryAsync } from "../core/agenda-engine"
import type { EventHandle } from "../events/store"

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
function receive<T>(reply: Reply<T>, path?: string): T {
	if (path) {
		const previous = guards.get(path) ?? { directories: {}, files: new Set<string>() }
		for (const file of reply.guard.files) previous.files.add(file)
		previous.directories = { ...reply.guard.directories, ...previous.directories }
		guards.set(path, previous)
	}
	if (reply.error) throw new Error(reply.error)
	return reply.result
}
/** Test driver only. Every decision and write belongs to the native owner. */
export async function syncCalendars(
	config: CalendarSyncConfig,
	remote: SyncRemote,
	options: { store: EventHandle; path: string; now?: () => number; signal?: AbortSignal },
): Promise<string[]> {
	const store = options.store,
		path = resolve(options.path),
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
