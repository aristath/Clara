import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { currentUserId, userDataDir, sanitizeUserId } from "../core/users"
import { publishSyncAvailable } from "../sync/change-signal"
import { chatStore, type FileChatStore } from "../chat/file-store"
import { saveNotificationHistory } from "./history"
import { NotificationFileStore } from "./file-store"
import { parseNotification, type NotificationRecord, type NotificationHistory } from "./records"
import type { MobileNotificationInput, MobileNotificationRow } from "./types"
export type { MobileNotificationInput, MobileNotificationRow, MobileNotificationKind } from "./types"

const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000
const MAX_PENDING_PER_DEVICE = 200
const trimmed = (value: string, name: string, max: number) => {
	const result = value.trim()
	if (!result) throw new Error(`${name} is required`)
	return result.slice(0, max)
}
const nonBlank = (value?: string | null): string | null => {
	const result = value?.trim()
	return result?.length ? result : null
}
const publicRow = ({ revision: _, receipts: __, ...row }: NotificationRecord): MobileNotificationRow =>
	structuredClone(row)
export class NotificationStore {
	readonly files: NotificationFileStore
	readonly chats: FileChatStore
	readonly userId: string | null
	private readonly temporary: boolean
	constructor(
		root: string,
		options: { userId?: string | null; chats?: FileChatStore; legacySources?: string[] } = {},
	) {
		this.temporary = root === ":memory:"
		if (this.temporary) root = mkdtempSync(join(tmpdir(), "clara-notifications-"))
		this.userId = options.userId ?? null
		this.chats = options.chats ?? chatStore(options.userId ?? undefined)
		this.files = new NotificationFileStore(
			root,
			options.legacySources,
			(history) => saveNotificationHistory(history, this.chats),
			() => this.changed(),
		)
	}
	private changed(): void {
		publishSyncAvailable(this.userId, "notifications")
	}
	private complete(): NotificationRecord[] {
		return this.files.snapshot(true).items
	}
	private prune(now: number, items: NotificationRecord[]): NotificationRecord[] {
		const expired = items.filter((item) => item.expires_at <= now)
		if (expired.length) {
			this.files.commit(
				[],
				expired.map((item) => item.id),
				null,
			)
			this.changed()
		}
		return items.filter((item) => item.expires_at > now)
	}
	enqueue(input: MobileNotificationInput, history?: NotificationHistory): number {
		const now = input.createdAt ?? Date.now(),
			expiresAt = input.expiresAt ?? now + DEFAULT_TTL_MS
		if (!Number.isSafeInteger(now) || !Number.isSafeInteger(expiresAt) || expiresAt <= now)
			throw new Error("notification expiry must be after creation")
		const target = nonBlank(input.devicePubkey)
		if (target && target.length > 200) throw new Error("devicePubkey is too long")
		const values = {
			dedupe_key: trimmed(input.dedupeKey, "dedupeKey", 200),
			kind: input.kind,
			title: trimmed(input.title, "title", 160),
			body: trimmed(input.body, "body", 8000),
			destination: trimmed(input.destination, "destination", 40),
			entity_id: nonBlank(input.entityId)?.slice(0, 200) ?? null,
			target_device_pubkey: target,
			silent: input.silent === true ? 1 : 0,
			created_at: now,
			expires_at: expiresAt,
		}
		parseNotification({ ...values, id: 1, revision: 0, receipts: {} })
		this.files.prepareMutation()
		const items = this.prune(now, this.complete())
		const existing = items.find((item) => item.dedupe_key === values.dedupe_key)
		// SQLite's conflict update keeps the original kind, creation time and acknowledgments.
		const record = parseNotification(
			existing
				? {
						...existing,
						...values,
						kind: existing.kind,
						created_at: existing.created_at,
						revision: existing.revision + 1,
					}
				: { ...values, id: this.files.allocate(), revision: 0, receipts: {} },
		)
		this.files.commit([record], [], history ?? null)
		this.changed()
		return record.id
	}
	pending(devicePubkey: string, now = Date.now()): MobileNotificationRow[] {
		const device = trimmed(devicePubkey, "devicePubkey", 200)
		return this.prune(now, this.complete())
			.filter(
				(item) =>
					!Object.hasOwn(item.receipts, device) &&
					(item.target_device_pubkey === null || item.target_device_pubkey === device),
			)
			.slice(0, MAX_PENDING_PER_DEVICE)
			.map(publicRow)
	}
	acknowledge(devicePubkey: string, ids: number[], at = Date.now()): number {
		const device = trimmed(devicePubkey, "devicePubkey", 200)
		this.files.prepareMutation()
		const writes: NotificationRecord[] = []
		for (const id of [...new Set(ids)].filter((id) => Number.isSafeInteger(id) && id > 0).slice(0, 200)) {
			const item = this.files.get(id)
			if (item && !Object.hasOwn(item.receipts, device))
				writes.push({ ...item, revision: item.revision + 1, receipts: { ...item.receipts, [device]: at } })
		}
		if (writes.length) {
			this.files.commit(writes, [], null)
			this.changed()
		}
		return writes.length
	}
	close(): void {
		this.files.close()
		if (this.temporary) rmSync(this.files.root, { recursive: true, force: true })
	}
}
export function createNotificationStore(
	root: string,
	options: ConstructorParameters<typeof NotificationStore>[1] = {},
): NotificationStore {
	return new NotificationStore(root, options)
}
const stores = new Map<string, NotificationStore>()
export function getNotificationStore(userId = currentUserId()): NotificationStore {
	const id = sanitizeUserId(userId)
	let store = stores.get(id)
	if (!store) {
		const directory = userDataDir(id)
		store = new NotificationStore(join(directory, "notifications"), {
			userId: id,
			legacySources: [join(directory, ".state.sqlite"), join(directory, ".sessions.sqlite")],
		})
		stores.set(id, store)
	}
	return store
}
export function enqueueMobileNotification(input: MobileNotificationInput, store = getNotificationStore()): number {
	return store.enqueue(input)
}
export function pendingMobileNotifications(
	devicePubkey: string,
	now = Date.now(),
	store = getNotificationStore(),
): MobileNotificationRow[] {
	return store.pending(devicePubkey, now)
}
export function acknowledgeMobileNotifications(
	devicePubkey: string,
	ids: number[],
	at = Date.now(),
	store = getNotificationStore(),
): number {
	return store.acknowledge(devicePubkey, ids, at)
}
