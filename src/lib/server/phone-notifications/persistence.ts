import { publishSyncAvailable } from "../sync/change-signal"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { currentUserId, sanitizeUserId, userDataDir } from "../core/users"
import { envelope, readCopies, writeCopies } from "../files/records"
import { IncomingNotificationStorageError, incomingNotificationFiles, recordPath, devicePath } from "./files"
import type { StoredPhoneNotification } from "./store"
import type { PhoneNotificationCommand } from "./commands"
export type NotificationCollection = "items" | "events" | "commands"
export interface NotificationEvent {
	event_id: number
	record_key: string
	event_type: string
	occurred_at: number
	payload_json: string
}
export interface NotificationPreferences {
	device_pubkey: string
	retention_days: number
	updated_at: number
}
interface Device {
	device_pubkey: string
	counts: Record<NotificationCollection, number>
	revokeRequestedAt?: number
}
export type NotificationMetadata = Omit<StoredPhoneNotification, "payload_json"> & { _order: number }
export type CommandMetadata = Omit<PhoneNotificationCommand, "input_text" | "result_json"> & { _order: number }
export const notificationRecordPath = (kind: NotificationCollection, device: string, id: string) =>
	recordPath(`${devicePath(device)}/${kind}`, id)
const bodyKeys: Record<NotificationCollection, string[]> = {
	items: ["payload_json"],
	events: ["payload_json"],
	commands: ["input_text", "result_json"],
}
export class PhoneNotificationStore {
	readonly userId: string
	readonly files: ReturnType<typeof incomingNotificationFiles>
	constructor(root: string, legacy?: string, userId = currentUserId()) {
		this.userId = userId
		this.files = incomingNotificationFiles(root, legacy)
		this.files.onCommit = (paths) => {
			if (paths.some((path) => path.includes("/commands/"))) publishSyncAvailable(this.userId, "phoneCommands")
		}
	}
	atomic<T>(fn: () => T): T {
		return this.files.atomic(fn)
	}
	devices(): string[] {
		const catalog = this.files.read<{ devices: string[] }>("catalog.json")!
		if (
			!catalog ||
			!Array.isArray(catalog.devices) ||
			!catalog.devices.every((device) => typeof device === "string") ||
			new Set(catalog.devices).size !== catalog.devices.length
		)
			throw new IncomingNotificationStorageError("Invalid notification device inventory")
		return catalog.devices
	}
	device(device: string): Device | null {
		if (!this.devices().includes(device)) return null
		const row = this.files.read<Device>(`${devicePath(device)}/meta.json`)
		if (
			row?.device_pubkey !== device ||
			!["items", "events", "commands"].every(
				(kind) =>
					Number.isSafeInteger(row.counts?.[kind as NotificationCollection]) &&
					row.counts[kind as NotificationCollection] >= 0,
			)
		)
			throw new IncomingNotificationStorageError("Notification device inventory unavailable")
		return row
	}
	ensureDevice(device: string): Device {
		const current = this.device(device)
		if (current) return current
		const row: Device = { device_pubkey: device, counts: { items: 0, events: 0, commands: 0 } }
		this.files.write("catalog.json", { devices: [...this.devices(), device] })
		this.files.write(`${devicePath(device)}/meta.json`, row)
		return row
	}
	preferences(device: string): NotificationPreferences | null {
		this.device(device)
		return this.files.read(`${devicePath(device)}/preferences.json`, true)
	}
	savePreferences(row: NotificationPreferences) {
		this.ensureDevice(row.device_pubkey)
		this.files.write(`${devicePath(row.device_pubkey)}/preferences.json`, row)
	}
	metadata<K extends NotificationCollection>(
		kind: K,
		device?: string,
	): (K extends "items"
		? NotificationMetadata
		: K extends "commands"
			? CommandMetadata
			: Omit<NotificationEvent, "payload_json">)[] {
		return (device === undefined ? this.devices() : [device]).flatMap((key) => {
			const entry = this.device(key)
			if (!entry) return []
			const rows = this.files.metadata(`${devicePath(key)}/${kind}`)
			if (rows.length !== entry.counts[kind])
				throw new IncomingNotificationStorageError(`Notification ${kind} inventory incomplete`)
			return rows
		}) as (K extends "items"
			? NotificationMetadata
			: K extends "commands"
				? CommandMetadata
				: Omit<NotificationEvent, "payload_json">)[]
	}
	private read<T>(kind: NotificationCollection, device: string, id: string): T | null {
		if (!this.device(device)) return null
		const path = notificationRecordPath(kind, device, id),
			meta = this.files.read<Record<string, unknown>>(path + "/meta.json", true)
		if (!meta) {
			if (this.metadata(kind, device).some((row) => "_id" in row && row._id === id))
				throw new IncomingNotificationStorageError("Existing notification record is missing")
			return null
		}
		const { _id: _id, _order: _order, ...values } = meta
		const body = this.files.read<Record<string, unknown>>(path + "/body.json")!
		if (!body || !bodyKeys[kind].every((key) => Object.hasOwn(body, key)))
			throw new IncomingNotificationStorageError("Notification body unavailable")
		return { ...values, ...body } as T
	}
	item(device: string, id: string) {
		return this.read<StoredPhoneNotification>("items", device, id)
	}
	event(device: string, id: number) {
		return this.read<NotificationEvent>("events", device, String(id))
	}
	command(id: string, device?: string): PhoneNotificationCommand | null {
		for (const key of device === undefined ? this.devices() : [device]) {
			const row = this.read<PhoneNotificationCommand>("commands", key, id)
			if (row) return row
		}
		return null
	}
	allocate(kind: "nextEventId" | "nextOrder"): number {
		this.files.ensure()
		const path = join(this.files.root, "allocation.json")
		try {
			const saved = readCopies(path),
				state = saved.value as { nextEventId: number; nextOrder: number }
			const id = state[kind]
			if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(id + 1))
				throw new IncomingNotificationStorageError("Notification allocation unavailable")
			state[kind]++
			writeCopies(path, envelope(state, saved.revision + 1))
			return id
		} catch (error) {
			throw new IncomingNotificationStorageError("Notification ID reservation unavailable", { cause: error })
		}
	}
	private save(kind: NotificationCollection, device: string, id: string, row: Record<string, unknown>) {
		return this.atomic(() => {
			const entry = this.ensureDevice(device),
				path = notificationRecordPath(kind, device, id),
				existing = this.files.read<Record<string, unknown>>(path + "/meta.json", true)
			const body = Object.fromEntries(bodyKeys[kind].map((key) => [key, row[key]])),
				meta = Object.fromEntries(Object.entries(row).filter(([key]) => !bodyKeys[kind].includes(key)))
			this.files.write(path + "/body.json", body)
			this.files.write(path + "/meta.json", {
				...meta,
				_id: id,
				_order: existing?._order ?? this.allocate("nextOrder"),
			})
			if (!existing)
				this.files.write(`${devicePath(device)}/meta.json`, {
					...entry,
					counts: { ...entry.counts, [kind]: entry.counts[kind] + 1 },
				})
		})
	}
	saveItem(row: StoredPhoneNotification) {
		this.save("items", row.device_pubkey, row.id, row as unknown as Record<string, unknown>)
	}
	saveEvent(device: string, row: NotificationEvent) {
		this.save("events", device, String(row.event_id), row as unknown as Record<string, unknown>)
	}
	saveCommand(row: PhoneNotificationCommand) {
		this.save("commands", row.device_pubkey, row.id, row as unknown as Record<string, unknown>)
	}
	private remove(kind: NotificationCollection, device: string, id: string) {
		const entry = this.device(device)!,
			path = notificationRecordPath(kind, device, id)
		if (!this.files.read(path + "/meta.json", true))
			throw new IncomingNotificationStorageError("Notification record disappeared during deletion")
		this.files.remove(path + "/body.json")
		this.files.remove(path + "/meta.json")
		this.files.cleanupRecord(path)
		this.files.write(`${devicePath(device)}/meta.json`, {
			...entry,
			counts: { ...entry.counts, [kind]: entry.counts[kind] - 1 },
		})
	}
	removeItem(device: string, id: string) {
		const key = `${device}:${id}`
		for (const row of this.metadata("events", device))
			if (row.record_key === key) this.remove("events", device, String(row.event_id))
		for (const row of this.metadata("commands", device))
			if (row.record_key === key) this.remove("commands", device, row.id)
		this.remove("items", device, id)
	}
}
const stores = new Map<string, PhoneNotificationStore>()
let testStore: PhoneNotificationStore | null = null
export function __setPhoneNotificationStoreForTests(store: PhoneNotificationStore | null) {
	testStore = store
}
export function createPhoneNotificationStore(root: string, legacy?: string, userId = currentUserId()) {
	return new PhoneNotificationStore(root, legacy, userId)
}
export function getPhoneNotificationStore(userId = currentUserId()): PhoneNotificationStore {
	const user = sanitizeUserId(userId)
	if (testStore?.userId === user) return testStore
	let store = stores.get(user)
	if (!store) {
		const dir = userDataDir(user)
		store = new PhoneNotificationStore(
			join(dir, "phone-notifications"),
			existsSync(join(dir, ".state.sqlite"))
				? join(dir, ".state.sqlite")
				: existsSync(join(dir, ".sessions.sqlite"))
					? join(dir, ".sessions.sqlite")
					: undefined,
			user,
		)
		stores.set(user, store)
	}
	return store
}
