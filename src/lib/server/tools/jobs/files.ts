import {
	renameSync,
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
import { randomUUID } from "node:crypto"
import { dirname, join, resolve } from "node:path"
import { assertRealDirectory, writeAtomicFile } from "../../files/atomic.ts"
import {
	JobStorageError,
	jobId,
	object,
	integer,
	parseJob,
	parseAllocation,
	parsePayload,
	readJobCopies,
	readJobJson,
	writeJobJson,
	type Payload,
} from "./records.ts"
import type { JobRecord, JobStatus } from "./model.ts"

interface Operation {
	revision: number
	meta: JobRecord
	writes: Record<string, Payload>
}
const payloadPath = (path: string) =>
	/^(args|result|comic|call-results)\.json$/.test(path) || /^iterations\/\d+\/(meta|result)\.json$/.test(path)
function parseOperation(value: unknown): Operation {
	if (!object(value) || !integer(value.revision) || !object(value.writes))
		throw new Error("Invalid tool job recovery operation")
	const meta = parseJob(value.meta)
	if (meta.revision !== value.revision || !Object.keys(value.writes).every(payloadPath))
		throw new Error("Invalid tool job recovery operation")
	for (const write of Object.values(value.writes))
		if (parsePayload(write).revision !== value.revision) throw new Error("Invalid tool job payload version")
	return structuredClone(value as unknown as Operation)
}
export const jobRelativePath = (id: string) => {
	if (!jobId(id)) throw new Error("Invalid tool job ID")
	return `items/${id.slice(0, 2)}/${id}`
}
const pendingStatus = (status: JobStatus) => ["queued", "running", "pending"].includes(status)
// Keep one writer per root even when the development module graph reloads.
const registryKey = Symbol.for("clara.tool-job-files")
const shared = globalThis as typeof globalThis & {
	[registryKey]?: { engines: Map<string, JobFiles>; unsafe: Set<JobFiles> }
}
const registry = (shared[registryKey] ??= { engines: new Map<string, JobFiles>(), unsafe: new Set<JobFiles>() })
const engines = registry.engines
/** An unreadable ledger may conceal a live shared-resource reservation. Resource-free work can continue. */
const unsafeLedgers = registry.unsafe
export const jobResourceStateAvailable = () => unsafeLedgers.size === 0
export function jobFiles(root: string, legacySources: string[] = []): JobFiles {
	const key = resolve(root)
	let files = engines.get(key)
	if (!files) {
		files = new JobFiles(key, legacySources)
		engines.set(key, files)
	}
	return files
}
export function closeJobFiles(root?: string): void {
	for (const [key, files] of engines)
		if (!root || key === resolve(root)) {
			files.close()
			engines.delete(key)
			unsafeLedgers.delete(files)
		}
}

/** One Core process owns synchronous mutations; every store for a root shares this writer. */
export class JobFiles {
	private initialized = false
	private indexReady = false
	private items = new Map<string, JobRecord>()
	private statuses = new Map<JobStatus, Set<string>>()
	private undelivered = new Set<string>()
	private sessions = new Map<string, Set<string>>()
	private calls = new Map<string, string>()
	private events = new Map<number, string>()
	private pending = new Map<string, Operation>()
	private unreadable = new Set<string>()
	private timer: ReturnType<typeof setTimeout> | undefined
	private recovering = false
	private completionListeners = new Map<string, Set<() => void>>()
	readonly root: string
	private legacySources: string[]
	constructor(root: string, legacySources: string[] = []) {
		this.root = root
		this.legacySources = legacySources
	}
	ensure(): void {
		if (this.initialized) return
		assertRealDirectory(this.root)
		const fresh = !existsSync(this.root) || readdirSync(this.root).length === 0
		if (fresh && this.legacySources.some(existsSync))
			throw new Error("Tool job migration is required before using file storage")
		if (fresh) {
			mkdirSync(join(this.root, "items"), { recursive: true, mode: 0o700 })
			if (
				!writeJobJson(
					join(this.root, "state.json"),
					{ revision: 0, nextOrder: 1, nextEventId: 1 },
					parseAllocation,
				)
			)
				throw new Error("Tool job initialization will be retried")
			writeAtomicFile(join(this.root, "initialized"), "initialized\n")
		}
		// A failed first save may leave only the unmistakable empty initialization state.
		if (!existsSync(join(this.root, "initialized")) && !this.legacySources.some(existsSync)) {
			const allowed = new Set(["items", "state.json", "state.json.bak"])
			if (
				readdirSync(this.root).every((name) => allowed.has(name)) &&
				readdirSync(join(this.root, "items")).length === 0
			) {
				const state = readJobCopies(join(this.root, "state.json"), parseAllocation)
				if (
					state.revision === 0 &&
					state.nextOrder === 1 &&
					state.nextEventId === 1 &&
					!state.migrationFingerprint
				)
					writeAtomicFile(join(this.root, "initialized"), "initialized\n")
			}
		}
		const guard = lstatSync(join(this.root, "initialized"), { throwIfNoEntry: false })
		if (!guard?.isFile() || guard.isSymbolicLink())
			throw new Error("Tool job migration/initialization is incomplete")
		assertRealDirectory(join(this.root, "items"))
		if (!lstatSync(join(this.root, "items"), { throwIfNoEntry: false })?.isDirectory())
			throw new Error("Tool job inventory is unavailable")
		this.initialized = true
		if (existsSync(join(this.root, "retiring"))) this.retry()
	}
	directory(id: string): string {
		return join(this.root, jobRelativePath(id))
	}
	private index(record: JobRecord): void {
		const old = this.items.get(record.id)
		if (old) {
			this.statuses.get(old.status)?.delete(old.id)
			if (old.event && this.events.get(old.event.id) === old.id) this.events.delete(old.event.id)
		}
		this.items.set(record.id, structuredClone(record))
		let status = this.statuses.get(record.status)
		if (!status) this.statuses.set(record.status, (status = new Set()))
		status.add(record.id)
		if (record.deliveredAt === null && !pendingStatus(record.status)) this.undelivered.add(record.id)
		else this.undelivered.delete(record.id)
		if (record.owner.sessionId) {
			let session = this.sessions.get(record.owner.sessionId)
			if (!session) this.sessions.set(record.owner.sessionId, (session = new Set()))
			session.add(record.id)
		}
		const conflict = this.calls.get(record.callKey)
		if (conflict && conflict !== record.id) throw new Error("Conflicting tool-call identities in job storage")
		this.calls.set(record.callKey, record.id)
		if (record.event && record.event.status !== "done") this.events.set(record.event.id, record.id)
		this.unreadable.delete(record.id)
	}
	private load(): void {
		try {
			this.ensure()
		} catch (error) {
			unsafeLedgers.add(this)
			this.retry()
			throw error
		}
		if (this.indexReady) return
		for (const shard of readdirSync(join(this.root, "items"))) {
			if (!/^[a-zA-Z0-9_-]{1,2}$/.test(shard)) throw new Error("Invalid tool job inventory shard")
			const directory = join(this.root, "items", shard)
			assertRealDirectory(directory)
			for (const id of readdirSync(directory)) {
				if (!jobId(id) || id.slice(0, 2) !== shard) throw new Error("Invalid tool job inventory entry")
				try {
					this.loadOne(id)
				} catch (error) {
					this.unavailable(id, error)
				}
			}
		}
		this.indexReady = true
		this.safety()
	}
	private operation(id: string): Operation | null {
		const path = join(this.directory(id), "operation.json")
		if (!existsSync(path) && !existsSync(path + ".bak")) return null
		const op = readJobCopies(path, parseOperation)
		if (op.meta.id !== id) throw new Error("Tool job recovery identity mismatch")
		return op
	}
	private loadOne(id: string): JobRecord {
		assertRealDirectory(this.directory(id))
		const op = this.operation(id)
		if (op) {
			this.pending.set(id, op)
			try {
				this.apply(op)
			} catch {
				this.retry()
			}
		}
		const meta = this.pending.get(id)?.meta ?? readJobCopies(join(this.directory(id), "meta.json"), parseJob)
		if (meta.id !== id) throw new Error("Tool job identity mismatch")
		this.index(meta)
		return structuredClone(meta)
	}
	/** Removing finished work also removes every in-memory index entry. */
	private forget(id: string): void {
		const row = this.items.get(id)
		if (row) {
			this.statuses.get(row.status)?.delete(id)
			if (this.calls.get(row.callKey) === id) this.calls.delete(row.callKey)
			if (row.owner.sessionId) this.sessions.get(row.owner.sessionId)?.delete(id)
			if (row.event && this.events.get(row.event.id) === id) this.events.delete(row.event.id)
		}
		this.items.delete(id)
		this.undelivered.delete(id)
		this.unreadable.delete(id)
		this.pending.delete(id)
		this.safety()
	}
	removeCompleted(id: string): void {
		const row = this.get(id)
		if (!row || pendingStatus(row.status)) throw new Error("Only finished jobs can be removed")
		const retiring = join(this.root, "retiring")
		assertRealDirectory(retiring)
		mkdirSync(retiring, { recursive: true, mode: 0o700 })
		const destination = join(retiring, id)
		renameSync(this.directory(id), destination)
		this.forget(id)
		try {
			for (const path of [dirname(this.directory(id)), retiring]) {
				const fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY)
				try {
					fsyncSync(fd)
				} finally {
					closeSync(fd)
				}
			}
			rmSync(destination, { recursive: true, force: true })
		} catch {
			this.retry()
		}
	}
	onCompletion(id: string, listener: () => void): () => void {
		let listeners = this.completionListeners.get(id)
		if (!listeners) this.completionListeners.set(id, (listeners = new Set()))
		listeners.add(listener)
		return () => {
			listeners.delete(listener)
			if (!listeners.size) this.completionListeners.delete(id)
		}
	}
	notifyCompletion(id: string): void {
		for (const listener of this.completionListeners.get(id) ?? []) listener()
	}
	private unavailable(id: string, error: unknown): void {
		if (!this.unreadable.has(id)) console.error(`Tool job ${id} unavailable; recovery will retry:`, error)
		this.unreadable.add(id)
		this.safety()
		this.retry()
	}
	private safety(): void {
		if (this.unreadable.size) unsafeLedgers.add(this)
		else unsafeLedgers.delete(this)
	}
	private apply(op: Operation): void {
		const directory = this.directory(op.meta.id)
		for (const [path, value] of Object.entries(op.writes))
			if (!writeJobJson(join(directory, path), value, parsePayload))
				throw new JobStorageError("Tool job payload redundancy will be retried")
		if (!writeJobJson(join(directory, "meta.json"), op.meta, parseJob))
			throw new JobStorageError("Tool job state redundancy will be retried")
		for (const suffix of ["", ".bak"]) rmSync(join(directory, "operation.json" + suffix), { force: true })
		const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY)
		try {
			fsyncSync(fd)
		} finally {
			closeSync(fd)
		}
		this.pending.delete(op.meta.id)
	}
	private retry(): void {
		if (this.timer) return
		this.timer = setTimeout(() => {
			this.timer = undefined
			this.recover()
		}, 3000)
		this.timer.unref()
	}
	recover(): void {
		if (this.recovering) return
		this.recovering = true
		try {
			if (!this.indexReady) {
				try {
					this.load()
				} catch {
					this.retry()
					return
				}
			}
			for (const [id, op] of this.pending) {
				try {
					this.apply(op)
					this.loadOne(id)
				} catch {
					/* Keep the durable operation. */
				}
			}
			for (const id of [...this.unreadable]) {
				try {
					this.get(id)
				} catch {
					/* Other jobs remain available. */
				}
			}
			const retiring = join(this.root, "retiring")
			if (existsSync(retiring)) {
				assertRealDirectory(retiring)
				for (const id of readdirSync(retiring)) {
					if (!jobId(id)) continue
					try {
						rmSync(join(retiring, id), { recursive: true, force: true })
					} catch {
						this.retry()
					}
				}
			}
			this.safety()
			if (this.pending.size || this.unreadable.size) this.retry()
		} finally {
			this.recovering = false
		}
	}
	reserve(kind: "order" | "event"): number {
		try {
			return this.allocate(kind)
		} catch (error) {
			throw new JobStorageError("Tool job allocation will retry", { cause: error })
		}
	}
	private allocate(kind: "order" | "event"): number {
		this.load()
		// Never allocate from an ambiguous high-water mark.
		const path = join(this.root, "state.json")
		const copies = [path, path + ".bak"].map((copy) => readJobJson(copy, parseAllocation))
		const state = copies.toSorted((a, b) => b.revision - a.revision)[0]
		state.nextOrder = Math.max(...copies.map((v) => v.nextOrder))
		state.nextEventId = Math.max(...copies.map((v) => v.nextEventId))
		const key = kind === "order" ? "nextOrder" : "nextEventId"
		const id = state[key]++
		if (!Number.isSafeInteger(state[key])) throw new Error("Tool job allocation exhausted")
		state.revision++
		if (!writeJobJson(path, state, parseAllocation))
			throw new Error("Tool job allocation redundancy will be retried")
		return id
	}
	get(id: string): JobRecord | null {
		this.load()
		if (!jobId(id)) return null
		if (!this.items.has(id) && !existsSync(this.directory(id))) return null
		try {
			return this.loadOne(id)
		} catch (error) {
			const cached = this.items.get(id)
			if (cached && !pendingStatus(cached.status) && !existsSync(this.directory(id))) {
				this.forget(id)
				return null
			}
			this.unavailable(id, error)
			throw error
		}
	}
	list(statuses?: JobStatus[], sessionId?: string, delivery = false): JobRecord[] {
		this.load()
		const ids = sessionId
			? (this.sessions.get(sessionId) ?? [])
			: delivery
				? this.undelivered
				: statuses
					? new Set(statuses.flatMap((status) => [...(this.statuses.get(status) ?? [])]))
					: this.items.keys()
		const rows: JobRecord[] = []
		for (const id of ids) {
			try {
				const record = this.get(id)
				if (
					record &&
					(!statuses || statuses.includes(record.status)) &&
					(!delivery || this.undelivered.has(id))
				)
					rows.push(record)
			} catch {
				/* Never schedule an unreadable job. */
			}
		}
		return rows.sort((a, b) => a.order - b.order)
	}
	requireInventory(sessionId?: string): void {
		this.load()
		for (const id of this.unreadable) {
			const known = this.items.get(id)
			if (!sessionId || !known || known.owner.sessionId === sessionId)
				throw new JobStorageError("Tool job ownership inventory is incomplete; recovery will retry")
		}
	}

	byCall(key: string): JobRecord | null {
		this.load()
		if (this.unreadable.size) throw new Error("Tool-call identity inventory is incomplete; retry after recovery")
		const id = this.calls.get(key)
		return id ? this.get(id) : null
	}
	eventJobs(): JobRecord[] {
		this.load()
		return [...this.events.values()]
			.flatMap((id) => {
				try {
					const row = this.get(id)
					return row ? [row] : []
				} catch {
					return []
				}
			})
			.sort((a, b) => a.event!.id - b.event!.id)
	}
	read(id: string, relative: string): Payload | null {
		if (!payloadPath(relative)) throw new Error("Invalid tool job payload path")
		if (!this.get(id)) return null
		const overlay = this.pending.get(id)?.writes[relative]
		if (overlay) return structuredClone(overlay)
		const path = join(this.directory(id), relative)
		if (!existsSync(path) && !existsSync(path + ".bak")) return null
		return readJobCopies(path, parsePayload)
	}
	commit(record: JobRecord, writes: Record<string, unknown> = {}): void {
		try {
			this.publish(record, writes)
		} catch (error) {
			throw new JobStorageError("Tool job mutation will retry", { cause: error })
		}
	}
	private publish(record: JobRecord, writes: Record<string, unknown>): void {
		this.load()
		const old = this.pending.get(record.id) ?? this.operation(record.id)
		if (old) {
			this.pending.set(record.id, old)
			this.apply(old)
		}
		const op: Operation = {
			revision: record.revision,
			meta: record,
			writes: Object.fromEntries(
				Object.entries(writes).map(([path, value]) => [path, { revision: record.revision, value }]),
			),
		}
		parseOperation(op)
		// Publish a newly admitted directory only after its complete intent is durable.
		const directory = this.directory(record.id)
		if (!existsSync(directory)) {
			const staging = join(this.root, "staging", randomUUID())
			assertRealDirectory(staging)
			mkdirSync(staging, { recursive: true, mode: 0o700 })
			writeJobJson(join(staging, "operation.json"), op, parseOperation)
			assertRealDirectory(dirname(directory))
			mkdirSync(dirname(directory), { recursive: true, mode: 0o700 })
			renameSync(staging, directory)
			const fd = openSync(dirname(directory), constants.O_RDONLY | constants.O_DIRECTORY)
			try {
				fsyncSync(fd)
			} finally {
				closeSync(fd)
			}
		} else writeJobJson(join(directory, "operation.json"), op, parseOperation)
		this.pending.set(record.id, op)
		this.index(record)
		try {
			this.apply(op)
		} catch {
			this.retry()
		}
	}
	iterationIds(id: string): number[] {
		if (!this.get(id)) return []
		const root = join(this.directory(id), "iterations")
		assertRealDirectory(root)
		const ids = existsSync(root)
			? readdirSync(root).map((name) => {
					if (!/^\d+$/.test(name) || !Number.isSafeInteger(Number(name)))
						throw new Error("Invalid workflow iteration")
					return Number(name)
				})
			: []
		for (const path of Object.keys(this.pending.get(id)?.writes ?? {})) {
			const match = /^iterations\/(\d+)\/meta.json$/.exec(path)
			if (match) ids.push(Number(match[1]))
		}
		return [...new Set(ids)].sort((a, b) => a - b)
	}
	close(): void {
		if (this.timer) clearTimeout(this.timer)
		this.timer = undefined
	}
}
