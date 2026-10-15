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
	TodoRecords,
	parseTodo,
	parseState,
	readTodoJson,
	todoRelativePath,
	type TodoRecord,
	type TodoState,
	isObject,
} from "./records.ts"
import { parseTodoOutbox, type TodoOutboxRecord } from "./outbox-records.ts"

export interface TodoOperation {
	revision: number
	id: string
	createdAt: number
	writes: TodoRecord[]
	deletes: number[]
	events: TodoOutboxRecord[]
}
function parseOperation(value: unknown): TodoOperation {
	if (
		!isObject(value) ||
		value.revision !== 0 ||
		typeof value.id !== "string" ||
		!Number.isFinite(value.createdAt) ||
		!Array.isArray(value.writes) ||
		!Array.isArray(value.deletes) ||
		!value.deletes.every((v) => Number.isSafeInteger(v) && v > 0) ||
		!Array.isArray(value.events)
	)
		throw new Error("Invalid pending todo operation")
	return {
		...value,
		writes: value.writes.map(parseTodo),
		events: value.events.map(parseTodoOutbox),
	} as unknown as TodoOperation
}
export const outboxRelativePath = (id: string) => `outbox/${createHash("sha256").update(id).digest("hex")}.json`

/** Per-todo files plus short-lived redo records; there is no persistent task catalog. */
export class TodoFileStore {
	readonly root: string
	readonly records: TodoRecords
	private pending = new Map<string, TodoOperation>()
	private state: TodoState | undefined
	private recovering = false
	private initializing = false
	private retryAt = 0
	private readonly legacySource?: string
	constructor(root: string, legacySource?: string) {
		this.root = root
		this.legacySource = legacySource
		this.records = new TodoRecords(root)
	}
	ensure(): void {
		assertRealDirectory(this.root)
		const fresh = !existsSync(this.root) || readdirSync(this.root).length === 0
		if (fresh && this.legacySource && existsSync(this.legacySource))
			throw new Error("Todo migration is required before using file storage")
		this.initializing ||= fresh
		// Resume a fresh installation interrupted before its guard, without resetting allocated state.
		if (
			!this.initializing &&
			!existsSync(join(this.root, "initialized")) &&
			!(this.legacySource && existsSync(this.legacySource))
		) {
			const directories = ["active", "archived", "operations", "outbox"]
			const allowed = new Set([...directories, "state.json", "state.json.bak"])
			if (
				readdirSync(this.root).every((name) => allowed.has(name)) &&
				directories.every((name) => {
					const path = join(this.root, name)
					assertRealDirectory(path)
					return !existsSync(path) || readdirSync(path).length === 0
				})
			) {
				if (!this.has("state.json")) this.initializing = true
				else {
					const states = ["state.json", "state.json.bak"].map((name) =>
						readTodoJson(join(this.root, name), parseState),
					)
					this.initializing = states.every(
						(state) =>
							state.revision === 0 &&
							state.nextId === 1 &&
							state.sortHighWater === 0 &&
							!state.migrationFingerprint,
					)
				}
			}
		}
		if (this.initializing) {
			for (const path of ["active", "archived", "operations", "outbox"]) {
				assertRealDirectory(join(this.root, path))
				mkdirSync(join(this.root, path), { recursive: true, mode: 0o700 })
			}
			if (!this.has("state.json"))
				this.records.write("state.json", { revision: 0, nextId: 1, sortHighWater: 0 }, parseState)
			writeAtomicFile(join(this.root, "initialized"), "initialized\n")
			this.initializing = false
		}
		const guard = lstatSync(join(this.root, "initialized"), { throwIfNoEntry: false })
		if (!guard?.isFile() || guard.isSymbolicLink())
			throw new Error("Todo initialization/migration is incomplete; restore or finish it before use")
		for (const path of ["active", "archived", "operations", "outbox"]) {
			assertRealDirectory(join(this.root, path))
			if (!lstatSync(join(this.root, path), { throwIfNoEntry: false })?.isDirectory())
				throw new Error(`Todo directory unavailable: ${path}`)
		}
	}
	allocate(count: number, sortHighWater?: number): number[] {
		this.prepareMutation()
		// A lone cold copy might predate a published reservation. Never lower an observed counter.
		const copies: TodoState[] = this.state ? [this.state] : []
		for (const path of ["state.json", "state.json.bak"]) {
			try {
				copies.push(readTodoJson(join(this.root, path), parseState))
			} catch {
				if (!this.state)
					throw new Error("Todo allocation state unavailable; restore both copies before creating tasks")
			}
		}
		const saved = this.records.read("state.json", parseState)
		this.state = {
			...saved,
			revision: Math.max(...copies.map((copy) => copy.revision)),
			nextId: Math.max(...copies.map((copy) => copy.nextId)),
			sortHighWater: Math.max(...copies.map((copy) => copy.sortHighWater)),
		}
		const ids = Array.from({ length: count }, (_, index) => this.state!.nextId + index)
		const next = {
			...this.state,
			revision: this.state.revision + 1,
			nextId: this.state.nextId + count,
			sortHighWater: Math.max(this.state.sortHighWater, sortHighWater ?? this.state.sortHighWater),
		}
		this.records.write("state.json", next, parseState)
		this.state = next
		return ids
	}
	allocation(): TodoState {
		this.ensure()
		return this.records.read("state.json", parseState)
	}
	prepareMutation(): void {
		this.recover()
		if (this.pending.size) throw new Error("A todo change is applied and awaiting storage recovery; please retry")
	}
	commit(writes: TodoRecord[], deletes: number[], events: TodoOutboxRecord[]): void {
		this.prepareMutation()
		const operation: TodoOperation = {
			revision: 0,
			id: randomUUID(),
			createdAt: Date.now(),
			writes: writes.map(parseTodo),
			deletes,
			events: events.map(parseTodoOutbox),
		}
		this.records.write(`operations/${operation.id}.json`, operation, parseOperation)
		this.pending.set(operation.id, operation)
		this.recover()
	}
	recover(): void {
		if (this.recovering) return
		this.ensure()
		if (Date.now() < this.retryAt) return
		this.recovering = true
		try {
			for (const name of this.names("operations")) {
				const operation = this.records.read(`operations/${name}`, parseOperation)
				if (`${operation.id}.json` !== name) throw new Error("Todo operation identity mismatch")
				this.pending.set(operation.id, operation)
			}
			for (const operation of this.pending.values()) {
				try {
					for (const record of operation.writes) {
						const target = todoRelativePath(record)
						// Replaying an interrupted operation must not replace a later record.
						let current: TodoRecord | undefined
						if (this.paths(record.id).length) {
							try {
								current = this.readPhysical(record.id)
							} catch {
								/* The committed redo record retains the complete new value. */
							}
						}
						if (
							(!current || current.revision <= record.revision) &&
							!this.records.write(target, record, parseTodo)
						)
							throw new Error("Todo recovery copy published; primary save will retry")
						const keep = current && current.revision > record.revision ? todoRelativePath(current) : target
						for (const old of this.paths(record.id)) if (old !== keep) this.remove(old)
					}
					for (const id of operation.deletes) for (const path of this.paths(id)) this.remove(path)
					for (const event of operation.events) {
						const path = outboxRelativePath(event.event.id)
						if (this.has(path)) {
							const old = this.records.read(path, parseTodoOutbox)
							if (!isDeepStrictEqual(old.event, event.event))
								throw new Error("Todo automation event id conflict")
						} else this.records.write(path, event, parseTodoOutbox)
					}
					this.remove(`operations/${operation.id}.json`)
					this.pending.delete(operation.id)
					this.retryAt = 0
				} catch (error) {
					this.retryAt = Date.now() + 3000
					console.warn(
						"Todo operation is applied; storage recovery will retry:",
						error instanceof Error ? error.message : "storage unavailable",
					)
					break
				}
			}
		} finally {
			this.recovering = false
		}
	}
	get(id: number): TodoRecord | null {
		this.recover()
		for (const operation of this.pending.values()) {
			if (operation.deletes.includes(id)) return null
			const record = operation.writes.find((record) => record.id === id)
			if (record) return structuredClone(record)
		}
		if (!this.paths(id).length) return null
		return this.readPhysical(id)
	}
	*iterate(archived: boolean | "all" = false, onError?: (message: string) => void): Generator<TodoRecord> {
		this.recover()
		const ids = new Set<number>()
		if (archived !== true) for (const name of this.names("active", onError)) ids.add(Number(name.slice(0, -5)))
		if (archived !== false)
			for (const year of this.years())
				for (const name of this.names(`archived/${year}`, onError)) ids.add(Number(name.slice(0, -5)))
		for (const operation of this.pending.values()) for (const record of operation.writes) ids.add(record.id)
		for (const id of ids) {
			if (!Number.isSafeInteger(id) || id < 1) throw new Error("Invalid todo filename")
			try {
				const record = this.get(id)
				if (record && (archived === "all" || (record.archivedAt !== null) === archived)) yield record
			} catch (error) {
				if (!onError) throw error
				onError(`Todo ${id} is unavailable; its files are preserved`)
			}
		}
	}
	*outboxRecords(): Generator<TodoOutboxRecord> {
		this.prepareMutation()
		for (const name of this.names("outbox")) yield this.records.read(`outbox/${name}`, parseTodoOutbox)
	}
	has(path: string): boolean {
		return Boolean(
			lstatSync(join(this.root, path), { throwIfNoEntry: false }) ??
			lstatSync(join(this.root, path + ".bak"), { throwIfNoEntry: false }),
		)
	}
	remove(path: string): void {
		const full = join(this.root, path)
		assertRealDirectory(dirname(full))
		for (const file of [full, full + ".bak"]) {
			const info = lstatSync(file, { throwIfNoEntry: false })
			if (info) {
				if (!info.isFile() || info.isSymbolicLink()) throw new Error("Todo records must be regular files")
				rmSync(file)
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
	private readPhysical(id: number): TodoRecord {
		let best: TodoRecord | undefined, error: unknown
		for (const path of this.paths(id))
			try {
				const record = this.records.read(path, parseTodo)
				if (record.id !== id) throw new Error("Todo filename does not match its ID")
				if (
					!best ||
					record.revision > best.revision ||
					(record.revision === best.revision && record.updatedAt > best.updatedAt)
				)
					best = record
				else if (
					record.revision === best.revision &&
					record.updatedAt === best.updatedAt &&
					!isDeepStrictEqual(record, best)
				)
					throw new Error("Conflicting todo copies; files preserved")
			} catch (cause) {
				error = cause
			}
		if (error instanceof Error && error.message.startsWith("Conflicting todo copies")) throw error
		if (!best) throw error instanceof Error ? error : new Error("Todo record unavailable")
		return best
	}
	private paths(id: number): string[] {
		const paths = [`active/${id}.json`, ...this.years().map((year) => `archived/${year}/${id}.json`)]
		return paths.filter((path) => this.has(path))
	}
	private years(): string[] {
		assertRealDirectory(join(this.root, "archived"))
		const entries = readdirSync(join(this.root, "archived"), { withFileTypes: true })
		for (const entry of entries)
			if (!/^\d{4}$/.test(entry.name) || !entry.isDirectory())
				throw new Error("Todo archive directory unavailable")
		return entries
			.filter((entry) => entry.isDirectory() && /^\d{4}$/.test(entry.name))
			.map((entry) => entry.name)
			.sort()
	}
	private names(directory: string, onError?: (message: string) => void): string[] {
		const path = join(this.root, directory)
		assertRealDirectory(path)
		const pattern =
			directory === "operations"
				? /^[0-9a-f-]{36}\.json(?:\.bak)?$/
				: directory === "outbox"
					? /^[0-9a-f]{64}\.json(?:\.bak)?$/
					: /^[1-9][0-9]*\.json(?:\.bak)?$/
		const names = new Set<string>()
		for (const name of readdirSync(path)) {
			if (!/\.json(?:\.bak)?$/.test(name)) continue
			if (!pattern.test(name)) {
				if (!onError) throw new Error(`Invalid todo record filename in ${directory}`)
				onError(`An invalid todo record filename in ${directory} was preserved`)
				continue
			}
			names.add(name.endsWith(".bak") ? name.slice(0, -4) : name)
		}
		return [...names]
	}
}
