import { randomUUID } from "node:crypto"
import {
	existsSync,
	readdirSync,
	mkdirSync,
	lstatSync,
	rmSync,
	openSync,
	closeSync,
	fsyncSync,
	constants,
} from "node:fs"
import { join, dirname } from "node:path"
import { assertRealDirectory, writeAtomicFile } from "../files/atomic.ts"
import {
	NotificationRecords,
	parseNotification,
	parseState,
	readNotificationJson,
	notificationRelativePath,
	isObject,
	type NotificationRecord,
	type NotificationState,
	parseHistory,
	type NotificationHistory,
} from "./records.ts"

interface NotificationOperation {
	revision: number
	id: string
	createdAt: number
	writes: NotificationRecord[]
	deletes: number[]
	history: NotificationHistory | null
}
function parseOperation(value: unknown): NotificationOperation {
	if (
		!isObject(value) ||
		value.revision !== 0 ||
		typeof value.id !== "string" ||
		!/^[a-f0-9-]{36}$/.test(value.id) ||
		!Number.isFinite(value.createdAt) ||
		!Array.isArray(value.writes) ||
		!Array.isArray(value.deletes) ||
		!value.deletes.every((id) => Number.isSafeInteger(id) && id > 0) ||
		!(value.history === null || isObject(value.history))
	)
		throw new Error("Invalid pending notification operation")
	return {
		...value,
		writes: value.writes.map(parseNotification),
		history: value.history === null ? null : parseHistory(value.history),
	} as unknown as NotificationOperation
}
/** Single Core writer, synchronous mutations, complete redo records and redundant current copies. */
export class NotificationFileStore {
	readonly root: string
	readonly records: NotificationRecords
	private readonly legacySources: string[]
	private readonly writeHistory?: (history: NotificationHistory) => void
	private readonly recovered?: () => void
	private timer: ReturnType<typeof setTimeout> | undefined
	private pending = new Map<string, NotificationOperation>()
	private recovering = false
	private retryAt = 0
	private recoveryWarnings: string[] = []
	private index: { items: NotificationRecord[]; warnings: string[]; refreshAt: number } | undefined
	constructor(
		root: string,
		legacySources: string[] = [],
		writeHistory?: (history: NotificationHistory) => void,
		recovered?: () => void,
	) {
		this.root = root
		this.legacySources = legacySources
		this.writeHistory = writeHistory
		this.recovered = recovered
		this.records = new NotificationRecords(root)
	}
	ensure(): void {
		assertRealDirectory(this.root)
		const fresh = !existsSync(this.root) || readdirSync(this.root).length === 0
		if (fresh && this.legacySources.some((path) => existsSync(path)))
			throw new Error("Notification migration is required before using file storage")
		if (fresh) {
			for (const name of ["items", "operations"])
				mkdirSync(join(this.root, name), { recursive: true, mode: 0o700 })
			this.records.write("state.json", { revision: 0, nextId: 1 }, parseState)
			writeAtomicFile(join(this.root, "initialized"), "initialized\n")
		}
		// Resume only an unmistakably empty new installation. A migration always supplies its source guard.
		if (!existsSync(join(this.root, "initialized")) && !this.legacySources.some((path) => existsSync(path))) {
			const allowed = new Set(["items", "operations", "state.json", "state.json.bak"])
			const empty =
				readdirSync(this.root).every((name) => allowed.has(name)) &&
				["items", "operations"].every((name) => {
					assertRealDirectory(join(this.root, name))
					return !existsSync(join(this.root, name)) || readdirSync(join(this.root, name)).length === 0
				})
			if (empty) {
				const copies = ["state.json", "state.json.bak"]
					.filter((name) => existsSync(join(this.root, name)))
					.map((name) => readNotificationJson(join(this.root, name), parseState))
				if (
					copies.every((state) => state.revision === 0 && state.nextId === 1 && !state.migrationFingerprint)
				) {
					for (const name of ["items", "operations"])
						mkdirSync(join(this.root, name), { recursive: true, mode: 0o700 })
					this.records.write("state.json", { revision: 0, nextId: 1 }, parseState)
					writeAtomicFile(join(this.root, "initialized"), "initialized\n")
				}
			}
		}
		const guard = lstatSync(join(this.root, "initialized"), { throwIfNoEntry: false })
		if (!guard?.isFile() || guard.isSymbolicLink())
			throw new Error("Notification initialization/migration is incomplete; restore or finish it before use")
		for (const name of ["items", "operations"]) {
			assertRealDirectory(join(this.root, name))
			if (!lstatSync(join(this.root, name), { throwIfNoEntry: false })?.isDirectory())
				throw new Error(`Notification directory unavailable: ${name}`)
		}
	}
	allocate(): number {
		this.prepareMutation()
		// Both copies must be readable before reserving an ID: a lost copy may have a higher high-water mark.
		const copies = ["state.json", "state.json.bak"].map((name) =>
			readNotificationJson(join(this.root, name), parseState),
		)
		const saved = this.records.read("state.json", parseState)
		const id = Math.max(saved.nextId, ...copies.map((copy) => copy.nextId))
		if (!Number.isSafeInteger(id + 1)) throw new Error("Notification ID counter exhausted")
		const state: NotificationState = {
			...saved,
			revision: Math.max(...copies.map((copy) => copy.revision)) + 1,
			nextId: id + 1,
		}
		if (!this.records.write("state.json", state, parseState))
			throw new Error("Notification ID reservation is incomplete; please retry")
		return id
	}
	prepareMutation(): void {
		this.recover()
		if (this.pending.size || this.recoveryWarnings.length)
			throw new Error("An notification change is awaiting storage recovery; please retry")
	}
	commit(writes: NotificationRecord[], deletes: number[], history: NotificationHistory | null): void {
		this.prepareMutation()
		const operation: NotificationOperation = {
			revision: 0,
			id: randomUUID(),
			createdAt: Date.now(),
			writes: writes.map(parseNotification),
			deletes,
			history: history === null ? null : parseHistory(history),
		}
		this.records.write(`operations/${operation.id}.json`, operation, parseOperation)
		this.pending.set(operation.id, operation)
		this.index = undefined
		this.recover()
	}
	recover(): void {
		if (this.recovering) return
		this.ensure()
		if (Date.now() < this.retryAt) return
		this.recovering = true
		this.recoveryWarnings = []
		try {
			for (const name of this.names("operations", (warning) => this.recoveryWarnings.push(warning))) {
				try {
					const operation = this.records.read(`operations/${name}`, parseOperation)
					if (`${operation.id}.json` !== name) throw new Error("Notification operation identity mismatch")
					if (this.records.degraded.has(`operations/${name}`))
						this.recoveryWarnings.push(`Notification operation ${name} has no readable disk copy`)
					this.pending.set(operation.id, operation)
				} catch {
					this.recoveryWarnings.push(`Notification operation ${name} is unavailable; recovery will retry`)
				}
			}
			for (const operation of this.pending.values()) {
				try {
					for (const record of operation.writes) {
						const path = notificationRelativePath(record.id)
						let current: NotificationRecord | undefined
						try {
							if (this.has(path)) current = this.records.read(path, parseNotification)
						} catch {
							/* The redo retains the complete value. */
						}
						if (
							(!current || current.revision <= record.revision) &&
							!this.records.write(path, record, parseNotification)
						)
							throw new Error("Notification recovery copy saved; primary publication will retry")
					}
					for (const id of operation.deletes) this.remove(notificationRelativePath(id))
					if (operation.history) {
						if (!this.writeHistory) throw new Error("Notification history writer is unavailable")
						this.writeHistory(operation.history)
					}
					this.remove(`operations/${operation.id}.json`)
					this.pending.delete(operation.id)
					this.recovered?.()
					this.index = undefined
				} catch (error) {
					console.warn(
						"Notification operation is applied; storage recovery will retry:",
						error instanceof Error ? error.message : "storage unavailable",
					)
					this.retryAt = Date.now() + 3000
					break
				}
			}
			if (this.recoveryWarnings.length) this.retryAt = Date.now() + 3000
		} finally {
			this.recovering = false
			if (this.pending.size || this.recoveryWarnings.length) this.scheduleRetry()
		}
	}
	get(id: number): NotificationRecord | null {
		this.recover()
		notificationRelativePath(id)
		for (const operation of this.pending.values()) {
			if (operation.deletes.includes(id)) return null
			const record = operation.writes.find((item) => item.id === id)
			if (record) return structuredClone(record)
		}
		const path = notificationRelativePath(id)
		if (!this.has(path)) {
			if (this.recoveryWarnings.length)
				throw new Error("Notification absence cannot be confirmed until recovery completes")
			return null
		}
		const record = this.records.read(path, parseNotification)
		if (record.id !== id) throw new Error("Notification filename does not match its ID")
		return record
	}
	snapshot(strict = false): { items: NotificationRecord[]; warnings: string[] } {
		this.recover()
		if (strict) this.index = undefined
		if (!this.index || Date.now() >= this.index.refreshAt) {
			const warnings = [...this.recoveryWarnings]
			const ids = new Set<number>()
			try {
				for (const shard of readdirSync(join(this.root, "items"), { withFileTypes: true })) {
					try {
						if (!/^\d{4,}$/.test(shard.name) || !shard.isDirectory())
							throw new Error("Invalid notification shard")
						for (const name of this.names(`items/${shard.name}`, (warning) => warnings.push(warning))) {
							const id = Number(name.slice(0, -5))
							if (notificationRelativePath(id) !== `items/${shard.name}/${name}`)
								throw new Error("Invalid notification placement")
							ids.add(id)
						}
					} catch {
						warnings.push(`Notification folder ${shard.name} is unavailable; its files are preserved`)
					}
				}
			} catch {
				warnings.push("Notification inventory is temporarily unavailable")
			}
			for (const operation of this.pending.values()) for (const record of operation.writes) ids.add(record.id)
			const items: NotificationRecord[] = []
			for (const id of [...ids].sort((a, b) => a - b)) {
				try {
					const item = this.get(id)
					if (item) items.push(item)
					if (this.records.degraded.has(notificationRelativePath(id)))
						warnings.push(`Notification ${id} is served from memory while storage recovers`)
				} catch {
					warnings.push(`Notification ${id} is unavailable; its files are preserved`)
				}
			}
			if (this.pending.size) warnings.push("Notification changes are awaiting storage/history recovery")
			this.index = { items, warnings, refreshAt: Date.now() + 3000 }
		}
		if (strict && this.index.warnings.length)
			throw new Error("Complete notification snapshot unavailable; sync will retry")
		return structuredClone({ items: this.index.items, warnings: this.index.warnings })
	}
	close(): void {
		if (this.timer) clearTimeout(this.timer)
		this.timer = undefined
		this.records.clear()
	}
	private scheduleRetry(): void {
		if (this.timer) return
		this.timer = setTimeout(() => {
			this.timer = undefined
			try {
				this.recover()
			} catch (error) {
				console.warn("Notification recovery will retry", error)
				this.scheduleRetry()
			}
		}, 3000)
		this.timer.unref?.()
	}
	has(path: string): boolean {
		assertRealDirectory(dirname(join(this.root, path)))
		return Boolean(
			lstatSync(join(this.root, path), { throwIfNoEntry: false }) ??
			lstatSync(join(this.root, path + ".bak"), { throwIfNoEntry: false }),
		)
	}
	remove(path: string): void {
		const full = join(this.root, path)
		assertRealDirectory(dirname(full))
		if (!existsSync(dirname(full))) return
		for (const name of [full, full + ".bak"]) {
			const info = lstatSync(name, { throwIfNoEntry: false })
			if (info) {
				if (!info.isFile() || info.isSymbolicLink())
					throw new Error("Notification records must be regular files")
				rmSync(name)
			}
		}
		const fd = openSync(dirname(full), constants.O_RDONLY | constants.O_DIRECTORY)
		try {
			fsyncSync(fd)
		} finally {
			closeSync(fd)
		}
		this.records.forget(path)
	}
	private names(directory: string, onError?: (message: string) => void): string[] {
		const full = join(this.root, directory)
		assertRealDirectory(full)
		const pattern = directory === "operations" ? /^[a-f0-9-]{36}\.json(?:\.bak)?$/ : /^[1-9][0-9]*\.json(?:\.bak)?$/
		const names = new Set<string>()
		for (const name of readdirSync(full)) {
			if (!/\.json(?:\.bak)?$/.test(name)) continue
			if (!pattern.test(name)) {
				if (!onError) throw new Error(`Invalid notification filename in ${directory}`)
				onError(`Invalid notification filename in ${directory}; preserved for recovery`)
				continue
			}
			names.add(name.replace(/\.bak$/, ""))
		}
		return [...names].sort()
	}
}
