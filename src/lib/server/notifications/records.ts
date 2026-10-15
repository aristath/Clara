import { randomUUID } from "node:crypto"
import { constants, closeSync, fstatSync, openSync, readFileSync, lstatSync, chmodSync, linkSync } from "node:fs"
import { dirname, join } from "node:path"
import { assertRealDirectory, writeAtomicFile } from "../files/atomic.ts"
import type { MobileNotificationRow } from "./types.ts"
export interface NotificationRecord extends MobileNotificationRow {
	revision: number
	receipts: Record<string, number>
}
export interface NotificationState {
	revision: number
	nextId: number
	migrationFingerprint?: string
	migrationComplete?: boolean
}
export interface NotificationHistory {
	messageId: number
	text: string
	createdAt: number
}
export const isObject = (v: unknown): v is Record<string, unknown> =>
	Boolean(v) && typeof v === "object" && !Array.isArray(v)
export const positiveId = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0
const timestamp = (v: unknown): v is number => Number.isSafeInteger(v)
export function parseNotification(value: unknown): NotificationRecord {
	if (
		!isObject(value) ||
		!positiveId(value.id) ||
		!Number.isSafeInteger(value.revision) ||
		(value.revision as number) < 0 ||
		!["chat", "proactive", "problem"].includes(value.kind as string) ||
		!["dedupe_key", "title", "body", "destination"].every(
			(key) => typeof value[key] === "string" && value[key].trim(),
		) ||
		!(value.entity_id === null || typeof value.entity_id === "string") ||
		!(value.target_device_pubkey === null || typeof value.target_device_pubkey === "string") ||
		![0, 1].includes(value.silent as number) ||
		!timestamp(value.created_at) ||
		!timestamp(value.expires_at) ||
		!isObject(value.receipts) ||
		!Object.entries(value.receipts).every(([key, time]) => Boolean(key.trim()) && timestamp(time))
	)
		throw new Error("Invalid notification record")
	return structuredClone(value as unknown as NotificationRecord)
}
export function parseState(value: unknown): NotificationState {
	if (
		!isObject(value) ||
		!positiveId(value.nextId) ||
		!Number.isSafeInteger(value.revision) ||
		(value.revision as number) < 0 ||
		(value.migrationComplete !== undefined && typeof value.migrationComplete !== "boolean") ||
		(value.migrationFingerprint !== undefined &&
			(typeof value.migrationFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(value.migrationFingerprint)))
	)
		throw new Error("Invalid notification allocation state; restore it before creating notifications")
	return structuredClone(value as unknown as NotificationState)
}
export function notificationRelativePath(id: number): string {
	if (!positiveId(id)) throw new Error("Invalid notification ID")
	return `items/${String(Math.floor(id / 1000)).padStart(4, "0")}/${id}.json`
}
export function parseHistory(value: unknown): NotificationHistory {
	if (
		!isObject(value) ||
		!positiveId(value.messageId) ||
		typeof value.text !== "string" ||
		!timestamp(value.createdAt)
	)
		throw new Error("Invalid notification history recovery record")
	return structuredClone(value as unknown as NotificationHistory)
}
export function readNotificationJson<T>(path: string, parse: (value: unknown) => T): T {
	assertRealDirectory(dirname(path))
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
	try {
		if (!fstatSync(fd).isFile()) throw new Error("Notification records must be regular files")
		let value: unknown
		try {
			value = JSON.parse(readFileSync(fd, "utf8"))
		} catch {
			throw new Error("Unreadable notification JSON")
		}
		return parse(value)
	} finally {
		closeSync(fd)
	}
}
export function preserveNotificationDamage<T>(path: string, parse: (value: unknown) => T): void {
	assertRealDirectory(dirname(path))
	try {
		readNotificationJson(path, parse)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return
		const stat = lstatSync(path)
		if (!stat.isFile() || stat.isSymbolicLink())
			throw new Error("Notification records must be regular files", { cause: error })
		chmodSync(path, 0o600)
		linkSync(path, `${path}.${randomUUID()}.damaged`)
	}
}
/** Bounded domain-local recovery cache, separate from the rebuildable query index. */
export class NotificationRecords {
	readonly root: string
	readonly degraded = new Set<string>()
	private cache = new Map<string, { revision: number }>()
	constructor(root: string) {
		this.root = root
	}
	read<T extends { revision: number }>(relative: string, parse: (value: unknown) => T): T {
		const path = join(this.root, relative)
		let primary: T | undefined, backup: T | undefined
		try {
			primary = readNotificationJson(path, parse)
		} catch {
			/* Try recovery copies. */
		}
		try {
			backup = readNotificationJson(path + ".bak", parse)
		} catch {
			/* Keep last good state. */
		}
		if (!primary && !backup) this.degraded.add(relative)
		else this.degraded.delete(relative)
		let value = primary ?? backup
		if (backup && value && backup.revision > value.revision) value = backup
		const previous = this.cache.get(relative) as T | undefined
		if (previous && (!value || previous.revision > value.revision)) {
			this.degraded.add(relative)
			value = previous
		}
		if (!value) throw new Error(`Notification record unavailable: ${relative}`)
		this.remember(relative, value)
		return structuredClone(value)
	}
	write<T extends { revision: number }>(relative: string, value: T, parse: (value: unknown) => T): boolean {
		const path = join(this.root, relative),
			next = parse(value),
			text = JSON.stringify(next, null, 2) + "\n"
		preserveNotificationDamage(path, parse)
		preserveNotificationDamage(path + ".bak", parse)
		let published = false
		const applied = () => {
			published = true
			this.remember(relative, next)
		}
		try {
			writeAtomicFile(path + ".bak", text, false, applied)
			writeAtomicFile(path, text, false, applied)
			return true
		} catch (error) {
			if (!published) throw error
			console.warn(
				`Notification record ${relative} was applied to a recovery copy; redundant save is incomplete.`,
			)
			return false
		}
	}
	forget(relative: string): void {
		this.cache.delete(relative)
		this.degraded.delete(relative)
	}
	clear(): void {
		this.cache.clear()
		this.degraded.clear()
	}
	private remember(relative: string, value: { revision: number }) {
		this.cache.delete(relative)
		this.cache.set(relative, structuredClone(value))
		if (this.cache.size > 256) this.cache.delete(this.cache.keys().next().value!)
	}
}
