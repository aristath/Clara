import { createHash, randomUUID } from "node:crypto"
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
import { isDeepStrictEqual } from "node:util"
import { assertRealDirectory, writeAtomicFile } from "../files/atomic.ts"
import {
	EventRecords,
	parseEvent,
	parseState,
	readEventJson,
	eventRelativePath,
	isObject,
	type EventRecord,
	type EventState,
} from "./records.ts"
import { parseEventOutbox, type EventOutboxRecord } from "./outbox-records.ts"

interface EventOperation {
	revision: number
	id: string
	createdAt: number
	writes: EventRecord[]
	deletes: number[]
	events: EventOutboxRecord[]
}
function parseOperation(value: unknown): EventOperation {
	if (
		!isObject(value) ||
		value.revision !== 0 ||
		typeof value.id !== "string" ||
		!/^[a-f0-9-]{36}$/.test(value.id) ||
		!Number.isFinite(value.createdAt) ||
		!Array.isArray(value.writes) ||
		!Array.isArray(value.deletes) ||
		!value.deletes.every((id) => Number.isSafeInteger(id) && id > 0) ||
		!Array.isArray(value.events)
	)
		throw new Error("Invalid pending event operation")
	return {
		...value,
		writes: value.writes.map(parseEvent),
		events: value.events.map(parseEventOutbox),
	} as unknown as EventOperation
}
export const outboxRelativePath = (id: string) => `outbox/${createHash("sha256").update(id).digest("hex")}.json`

/** Single Core writer, synchronous mutations, complete redo records and redundant current copies. */
export class EventFileStore {
	readonly root: string
	readonly records: EventRecords
	private readonly legacySource?: string
	private pending = new Map<string, EventOperation>()
	private recovering = false
	private retryAt = 0
	private recoveryWarnings: string[] = []
	private index: { items: EventRecord[]; warnings: string[]; refreshAt: number } | undefined
	constructor(root: string, legacySource?: string) {
		this.root = root
		this.legacySource = legacySource
		this.records = new EventRecords(root)
	}
	ensure(): void {
		assertRealDirectory(this.root)
		const fresh = !existsSync(this.root) || readdirSync(this.root).length === 0
		if (fresh && this.legacySource && existsSync(this.legacySource))
			throw new Error("Event migration is required before using file storage")
		if (fresh) {
			for (const name of ["items", "operations", "outbox"])
				mkdirSync(join(this.root, name), { recursive: true, mode: 0o700 })
			this.records.write("state.json", { revision: 0, nextId: 1 }, parseState)
			writeAtomicFile(join(this.root, "initialized"), "initialized\n")
		}
		// Resume only an unmistakably empty new installation. A migration always supplies its source guard.
		if (!existsSync(join(this.root, "initialized")) && !(this.legacySource && existsSync(this.legacySource))) {
			const allowed = new Set(["items", "operations", "outbox", "state.json", "state.json.bak"])
			const empty =
				readdirSync(this.root).every((name) => allowed.has(name)) &&
				["items", "operations", "outbox"].every((name) => {
					assertRealDirectory(join(this.root, name))
					return !existsSync(join(this.root, name)) || readdirSync(join(this.root, name)).length === 0
				})
			if (empty) {
				const copies = ["state.json", "state.json.bak"]
					.filter((name) => existsSync(join(this.root, name)))
					.map((name) => readEventJson(join(this.root, name), parseState))
				if (
					copies.every((state) => state.revision === 0 && state.nextId === 1 && !state.migrationFingerprint)
				) {
					for (const name of ["items", "operations", "outbox"])
						mkdirSync(join(this.root, name), { recursive: true, mode: 0o700 })
					this.records.write("state.json", { revision: 0, nextId: 1 }, parseState)
					writeAtomicFile(join(this.root, "initialized"), "initialized\n")
				}
			}
		}
		const guard = lstatSync(join(this.root, "initialized"), { throwIfNoEntry: false })
		if (!guard?.isFile() || guard.isSymbolicLink())
			throw new Error("Event initialization/migration is incomplete; restore or finish it before use")
		for (const name of ["items", "operations", "outbox"]) {
			assertRealDirectory(join(this.root, name))
			if (!lstatSync(join(this.root, name), { throwIfNoEntry: false })?.isDirectory())
				throw new Error(`Event directory unavailable: ${name}`)
		}
	}
	allocate(): number {
		this.prepareMutation()
		// Both copies must be readable before reserving an ID: a lost copy may have a higher high-water mark.
		const copies = ["state.json", "state.json.bak"].map((name) => readEventJson(join(this.root, name), parseState))
		const saved = this.records.read("state.json", parseState)
		const id = Math.max(...copies.map((copy) => copy.nextId))
		if (!Number.isSafeInteger(id + 1)) throw new Error("Event ID counter exhausted")
		const state: EventState = {
			...saved,
			revision: Math.max(...copies.map((copy) => copy.revision)) + 1,
			nextId: id + 1,
		}
		if (!this.records.write("state.json", state, parseState))
			throw new Error("Event ID reservation is incomplete; please retry")
		return id
	}
	prepareMutation(): void {
		this.recover()
		if (this.pending.size || this.recoveryWarnings.length)
			throw new Error("An event change is awaiting storage recovery; please retry")
	}
	commit(writes: EventRecord[], deletes: number[], events: EventOutboxRecord[]): void {
		this.prepareMutation()
		const operation: EventOperation = {
			revision: 0,
			id: randomUUID(),
			createdAt: Date.now(),
			writes: writes.map(parseEvent),
			deletes,
			events: events.map(parseEventOutbox),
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
					if (`${operation.id}.json` !== name) throw new Error("Event operation identity mismatch")
					if (this.records.degraded.has(`operations/${name}`))
						this.recoveryWarnings.push(`Event operation ${name} has no readable disk copy`)
					this.pending.set(operation.id, operation)
				} catch {
					this.recoveryWarnings.push(`Event operation ${name} is unavailable; recovery will retry`)
				}
			}
			for (const operation of this.pending.values()) {
				try {
					for (const record of operation.writes) {
						const path = eventRelativePath(record.id)
						let current: EventRecord | undefined
						try {
							if (this.has(path)) current = this.records.read(path, parseEvent)
						} catch {
							/* The redo retains the complete value. */
						}
						if (
							(!current || current.revision <= record.revision) &&
							!this.records.write(path, record, parseEvent)
						)
							throw new Error("Event recovery copy saved; primary publication will retry")
					}
					for (const id of operation.deletes) this.remove(eventRelativePath(id))
					for (const event of operation.events) {
						const path = outboxRelativePath(event.event.id)
						if (this.has(path)) {
							if (!isDeepStrictEqual(this.records.read(path, parseEventOutbox).event, event.event))
								throw new Error("Event automation ID conflict")
						} else if (!this.records.write(path, event, parseEventOutbox))
							throw new Error("Event outbox primary publication will retry")
					}
					this.remove(`operations/${operation.id}.json`)
					this.pending.delete(operation.id)
					this.index = undefined
				} catch (error) {
					console.warn(
						"Event operation is applied; storage recovery will retry:",
						error instanceof Error ? error.message : "storage unavailable",
					)
					this.retryAt = Date.now() + 3000
					break
				}
			}
			if (this.recoveryWarnings.length) this.retryAt = Date.now() + 3000
		} finally {
			this.recovering = false
		}
	}
	get(id: number): EventRecord | null {
		this.recover()
		eventRelativePath(id)
		for (const operation of this.pending.values()) {
			if (operation.deletes.includes(id)) return null
			const record = operation.writes.find((item) => item.id === id)
			if (record) return structuredClone(record)
		}
		const path = eventRelativePath(id)
		if (!this.has(path)) {
			if (this.recoveryWarnings.length)
				throw new Error("Event absence cannot be confirmed until recovery completes")
			return null
		}
		const record = this.records.read(path, parseEvent)
		if (record.id !== id) throw new Error("Event filename does not match its ID")
		return record
	}
	snapshot(strict = false): { items: EventRecord[]; warnings: string[] } {
		this.recover()
		if (strict) this.index = undefined
		if (!this.index || Date.now() >= this.index.refreshAt) {
			const warnings = [...this.recoveryWarnings]
			const ids = new Set<number>()
			try {
				for (const shard of readdirSync(join(this.root, "items"), { withFileTypes: true })) {
					try {
						if (!/^\d{4,}$/.test(shard.name) || !shard.isDirectory()) throw new Error("Invalid event shard")
						for (const name of this.names(`items/${shard.name}`, (warning) => warnings.push(warning))) {
							const id = Number(name.slice(0, -5))
							if (eventRelativePath(id) !== `items/${shard.name}/${name}`)
								throw new Error("Invalid event placement")
							ids.add(id)
						}
					} catch {
						warnings.push(`Event folder ${shard.name} is unavailable; its files are preserved`)
					}
				}
			} catch {
				warnings.push("Event inventory is temporarily unavailable")
			}
			for (const operation of this.pending.values()) for (const record of operation.writes) ids.add(record.id)
			const items: EventRecord[] = []
			for (const id of [...ids].sort((a, b) => a - b)) {
				try {
					const item = this.get(id)
					if (item) items.push(item)
					if (this.records.degraded.has(eventRelativePath(id)))
						warnings.push(`Event ${id} is served from memory while storage recovers`)
				} catch {
					warnings.push(`Event ${id} is unavailable; its files are preserved`)
				}
			}
			if (this.pending.size) warnings.push("Event changes are awaiting redundant storage publication")
			this.index = { items, warnings, refreshAt: Date.now() + 3000 }
		}
		if (strict && this.index.warnings.length)
			throw new Error("Complete event snapshot unavailable; sync will retry")
		return structuredClone({ items: this.index.items, warnings: this.index.warnings })
	}
	*outboxRecords(): Generator<EventOutboxRecord> {
		this.prepareMutation()
		for (const name of this.names("outbox", (warning) => console.warn(warning))) {
			try {
				const record = this.records.read(`outbox/${name}`, parseEventOutbox)
				if (outboxRelativePath(record.event.id) !== `outbox/${name}`)
					throw new Error("Event outbox identity mismatch")
				yield record
			} catch (error) {
				console.warn(
					`Event outbox ${name} unavailable; retrying on the next poll`,
					error instanceof Error ? error.message : "storage unavailable",
				)
			}
		}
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
				if (!info.isFile() || info.isSymbolicLink()) throw new Error("Event records must be regular files")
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
		const pattern =
			directory === "operations"
				? /^[a-f0-9-]{36}\.json(?:\.bak)?$/
				: directory === "outbox"
					? /^[a-f0-9]{64}\.json(?:\.bak)?$/
					: /^[1-9][0-9]*\.json(?:\.bak)?$/
		const names = new Set<string>()
		for (const name of readdirSync(full)) {
			if (!/\.json(?:\.bak)?$/.test(name)) continue
			if (!pattern.test(name)) {
				if (!onError) throw new Error(`Invalid event filename in ${directory}`)
				onError(`Invalid event filename in ${directory}; preserved for recovery`)
				continue
			}
			names.add(name.replace(/\.bak$/, ""))
		}
		return [...names].sort()
	}
}
