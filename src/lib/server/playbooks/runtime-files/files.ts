import {
	existsSync,
	readdirSync,
	mkdirSync,
	lstatSync,
	rmSync,
	readFileSync,
	renameSync,
	openSync,
	closeSync,
	fsyncSync,
	constants,
} from "node:fs"
import { dirname, join, resolve } from "node:path"
import { randomUUID } from "node:crypto"
import { assertRealDirectory, writeAtomicFile } from "../../files/atomic.ts"
import {
	envelope,
	readCopies,
	writeCopies,
	readJson,
	PlaybookStorageError,
	parseCopy,
	key,
	type RecordCopy,
} from "./records.ts"

interface Allocation {
	nextOrder: number
	nextEventId: number
	nextRevision: number
	migrationFingerprint?: string
}
interface Operation {
	revision: number
	writes: Record<string, RecordCopy>
}
export class PendingPlaybookSave extends PlaybookStorageError {
	readonly retry: () => unknown
	constructor(message: string, retry: () => unknown, cause: unknown) {
		super(message, { cause })
		this.retry = retry
	}
}
const registryKey = Symbol.for("clara.playbook-runtime-files")
const shared = globalThis as typeof globalThis & { [registryKey]?: Map<string, PlaybookFiles> }
const writers = (shared[registryKey] ??= new Map<string, PlaybookFiles>())
export function playbookFiles(root: string, legacy?: string): PlaybookFiles {
	const path = resolve(root)
	let files = writers.get(path)
	if (!files) {
		files = new PlaybookFiles(path, legacy)
		writers.set(path, files)
	}
	return files
}
export function closePlaybookFiles(root?: string): void {
	for (const [path, files] of writers)
		if (!root || path === resolve(root)) {
			files.close()
			writers.delete(path)
		}
}
const validPath = (path: string) =>
	/^(queue|runs)\/[a-f0-9]{2}\/[a-f0-9]{64}\/(meta|inputs|artifacts|last-output)\.json$/.test(path) ||
	/^runs\/[a-f0-9]{2}\/[a-f0-9]{64}\/steps\/[a-f0-9]{64}\/(meta|artifacts|output)\.json$/.test(path) ||
	/^runs\/[a-f0-9]{2}\/[a-f0-9]{64}\/events\/\d{20}-\d{20}\.json$/.test(path)
function parseOperation(value: unknown): Operation {
	const op = value as Operation
	if (
		!op ||
		!Number.isSafeInteger(op.revision) ||
		!op.writes ||
		!Object.keys(op.writes).length ||
		!Object.keys(op.writes).every(validPath)
	)
		throw new PlaybookStorageError("Invalid pending playbook operation")
	for (const record of Object.values(op.writes))
		if (parseCopy(record).revision !== op.revision)
			throw new PlaybookStorageError("Invalid pending playbook version")
	return op
}
function allocation(value: unknown): Allocation {
	const state = value as Allocation
	if (
		!state ||
		![state.nextOrder, state.nextEventId, state.nextRevision].every((v) => Number.isSafeInteger(v) && v > 0)
	)
		throw new PlaybookStorageError("Invalid playbook allocation state")
	return state
}
function ownerIdentity(): string {
	// Linux start time distinguishes a reused PID. Other supported hosts retain PID protection.
	try {
		return `${process.pid}:${readFileSync(`/proc/${process.pid}/stat`, "utf8").split(") ")[1].split(" ")[19]}`
	} catch {
		return String(process.pid)
	}
}
export class PlaybookFiles {
	readonly root: string
	private legacy?: string
	private ready = false
	private ownsLock = false
	private staging: Map<string, unknown> | null = null
	private pending = new Map<string, Operation>()
	private timer?: ReturnType<typeof setTimeout>
	private queueMeta = new Map<string, Record<string, unknown>>()
	private runMeta = new Map<string, Record<string, unknown>>()
	private activeQueueMeta = new Map<string, Record<string, unknown>>()
	private activeRunMeta = new Map<string, Record<string, unknown>>()
	private broken = new Set<string>()
	private deferred = new Map<string, () => void>()
	private loaded = false
	constructor(root: string, legacy?: string) {
		this.root = root
		this.legacy = legacy
	}
	private lock(): void {
		if (this.ownsLock) return
		const path = join(this.root, "writer.json")
		if (existsSync(path)) {
			const owner = readJson(path) as { pid: number; identity: string }
			let live = true
			try {
				process.kill(owner.pid, 0)
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ESRCH") live = false
				else throw error
			}
			if (live) {
				let identity = String(owner.pid)
				try {
					identity = `${owner.pid}:${readFileSync(`/proc/${owner.pid}/stat`, "utf8").split(") ")[1].split(" ")[19]}`
				} catch {
					/* PID-only host. */
				}
				if (identity === owner.identity)
					throw new PlaybookStorageError("Playbook runtime already has a writer; stop the other Core process")
			}
			rmSync(path)
		}
		writeAtomicFile(path, JSON.stringify({ pid: process.pid, identity: ownerIdentity() }), true)
		this.ownsLock = true
	}
	ensure(): void {
		try {
			this.ensureStorage()
		} catch (error) {
			if (error instanceof PlaybookStorageError) throw error
			throw new PlaybookStorageError("Playbook storage initialization unavailable", { cause: error })
		}
	}
	private ensureStorage(): void {
		if (this.ready) return
		assertRealDirectory(this.root)
		const fresh = !existsSync(this.root) || readdirSync(this.root).length === 0
		if (fresh && this.legacy && existsSync(this.legacy))
			throw new PlaybookStorageError("Playbook runtime migration is required")
		mkdirSync(this.root, { recursive: true, mode: 0o700 })
		this.lock()
		if (fresh) {
			for (const directory of ["queue", "runs", "pending"]) mkdirSync(join(this.root, directory), { mode: 0o700 })
			writeCopies(join(this.root, "state.json"), envelope({ nextOrder: 1, nextEventId: 1, nextRevision: 1 }, 0))
			writeAtomicFile(join(this.root, "initialized"), "initialized\n")
		}
		if (!existsSync(join(this.root, "initialized")) && !(this.legacy && existsSync(this.legacy))) {
			const allowed = new Set(["writer.json", "state.json", "state.json.bak", "queue", "runs", "pending"])
			const empty = ["queue", "runs", "pending"].every(
				(dir) => !existsSync(join(this.root, dir)) || readdirSync(join(this.root, dir)).length === 0,
			)
			if (empty && readdirSync(this.root).every((name) => allowed.has(name) || name.endsWith(".tmp"))) {
				for (const dir of ["queue", "runs", "pending"])
					mkdirSync(join(this.root, dir), { recursive: true, mode: 0o700 })
				if (!existsSync(join(this.root, "state.json")) && !existsSync(join(this.root, "state.json.bak")))
					writeCopies(
						join(this.root, "state.json"),
						envelope({ nextOrder: 1, nextEventId: 1, nextRevision: 1 }, 0),
					)
				const initial = allocation(readCopies(join(this.root, "state.json")).value)
				if (
					initial.nextOrder === 1 &&
					initial.nextEventId === 1 &&
					initial.nextRevision === 1 &&
					!initial.migrationFingerprint
				)
					writeAtomicFile(join(this.root, "initialized"), "initialized\n")
			}
		}
		if (!existsSync(join(this.root, "initialized")))
			throw new PlaybookStorageError("Playbook runtime initialization/migration is incomplete")
		for (const directory of ["queue", "runs", "pending"]) {
			assertRealDirectory(join(this.root, directory))
			if (!lstatSync(join(this.root, directory), { throwIfNoEntry: false })?.isDirectory())
				throw new PlaybookStorageError(`Playbook ${directory} inventory is missing`)
		}
		allocation(readCopies(join(this.root, "state.json")).value)
		this.ready = true
		for (const name of readdirSync(join(this.root, "pending"))
			.filter((n) => n.endsWith(".json") || n.endsWith(".json.bak"))
			.map((n) => n.replace(/\.bak$/, ""))) {
			if (!/^[a-f0-9-]+\.json$/.test(name)) throw new PlaybookStorageError("Unknown pending playbook operation")
			if (this.pending.has(name)) continue
			try {
				const op = parseOperation(readCopies(join(this.root, "pending", name)).value)
				this.pending.set(name, op)
				this.apply(name, op)
			} catch (error) {
				this.broken.add(`pending/${name}`)
				console.warn("Playbook operation recovery deferred:", error)
				this.scheduleRetry()
			}
		}
	}
	private recoverUnknownOperations(): void {
		for (const relative of [...this.broken])
			if (relative.startsWith("pending/")) {
				const name = relative.slice(8)
				try {
					const op = parseOperation(readCopies(join(this.root, relative)).value)
					this.pending.set(name, op)
					this.apply(name, op)
				} catch {
					/* Preserve and retry ambiguous journals. */
				}
			}
	}
	hasAmbiguousOperation(): boolean {
		return [...this.broken].some((path) => path.startsWith("pending/") && !this.pending.has(path.slice(8)))
	}
	private scheduleRetry(): void {
		if (this.timer) return
		this.timer = setTimeout(() => {
			this.timer = undefined
			try {
				this.ensure()
				this.recoverUnknownOperations()
				for (const [path, check] of this.deferred) {
					try {
						check()
						this.deferred.delete(path)
					} catch {
						/* The damaged run remains isolated. */
					}
				}
				for (const [name, op] of this.pending) {
					try {
						writeCopies(join(this.root, "pending", name), envelope(op, op.revision))
						this.apply(name, op)
					} catch {
						/* Retry without holding unrelated records. */
					}
				}
				this.loaded = false
				this.load()
			} catch {
				/* Keep retrying readable state. */
			}
			if (this.pending.size || this.broken.size || this.deferred.size) this.scheduleRetry()
		}, 3000)
		this.timer.unref()
	}
	private apply(name: string, op: Operation): void {
		for (const [relative, record] of Object.entries(op.writes)) {
			const path = join(this.root, relative)
			let current: RecordCopy | undefined
			try {
				current = readCopies(path)
			} catch {
				/* Journal is the authoritative recoverable copy. */
			}
			if (current && current.revision > record.revision) continue
			if (current?.revision === record.revision && current.checksum !== record.checksum)
				throw new PlaybookStorageError("Conflicting playbook transaction")
			writeCopies(path, record)
			this.index(relative, record.value)
		}
		// A replay is idempotent, including interruption while removing the journal copies.
		for (const suffix of [".bak", ""]) rmSync(join(this.root, "pending", name + suffix), { force: true })
		this.pending.delete(name)
		this.broken.delete(`pending/${name}`)
	}
	private index(path: string, value: unknown): void {
		if (!/^((queue|runs)\/[a-f0-9]{2}\/[a-f0-9]{64})\/meta\.json$/.test(path)) return
		const meta = value as Record<string, unknown>
		if (
			typeof meta.id !== "string" ||
			path.split("/")[2] !== key(String(meta.id)) ||
			typeof meta.status !== "string" ||
			typeof meta.createdAt !== "number" ||
			typeof meta.updatedAt !== "number"
		)
			throw new PlaybookStorageError("Invalid playbook metadata")
		;(path.startsWith("queue/") ? this.queueMeta : this.runMeta).set(path, structuredClone(meta))
		const active = path.startsWith("queue/") ? this.activeQueueMeta : this.activeRunMeta
		if (["queued", "claimed", "running", "waiting"].includes(meta.status)) active.set(path, structuredClone(meta))
		else active.delete(path)
		this.broken.delete(path)
	}
	private load(): void {
		this.ensure()
		if (this.loaded) return
		for (const kind of ["queue", "runs"])
			for (const shard of readdirSync(join(this.root, kind))) {
				if (!/^[a-f0-9]{2}$/.test(shard)) throw new PlaybookStorageError("Invalid playbook inventory shard")
				assertRealDirectory(join(this.root, kind, shard))
				for (const id of readdirSync(join(this.root, kind, shard))) {
					if (!/^[a-f0-9]{64}$/.test(id) || id.slice(0, 2) !== shard)
						throw new PlaybookStorageError("Invalid playbook inventory entry")
					const relative = `${kind}/${shard}/${id}/meta.json`
					try {
						this.index(relative, readCopies(join(this.root, relative)).value)
					} catch (error) {
						this.broken.add(relative)
						console.warn("Playbook record isolated:", relative, error)
						this.scheduleRetry()
					}
				}
			}
		this.loaded = true
	}
	metadata(kind: "queue" | "runs", active = false): Record<string, unknown>[] {
		this.load()
		const map = new Map(
			active
				? kind === "queue"
					? this.activeQueueMeta
					: this.activeRunMeta
				: kind === "queue"
					? this.queueMeta
					: this.runMeta,
		)
		for (const [path, value] of this.staging ?? [])
			if (path.startsWith(kind + "/") && path.endsWith("/meta.json") && !path.includes("/steps/")) {
				if (
					!active ||
					["queued", "claimed", "running", "waiting"].includes((value as { status: string }).status)
				)
					map.set(path, value as Record<string, unknown>)
				else map.delete(path)
			}
		return [...map.values()].map((v) => structuredClone(v))
	}
	assertAdmissionSafe(): void {
		this.load()
		if (this.broken.size || this.pending.size)
			throw new PlaybookStorageError(
				"Some playbook identities are unavailable; new admission will be retried after recovery",
			)
	}
	defer(path: string, check: () => void): void {
		this.deferred.set(path, check)
		this.scheduleRetry()
	}
	blocked(path: string): boolean {
		if (this.deferred.has(path) || [...this.broken].some((relative) => relative.startsWith(path + "/"))) return true
		return [...this.pending.values()].some((op) => Object.keys(op.writes).some((p) => p.startsWith(path + "/")))
	}
	read<T>(relative: string, optional = false): T | null {
		if (!validPath(relative)) throw new PlaybookStorageError("Invalid playbook record path")
		this.ensure()
		if (this.staging?.has(relative)) return structuredClone(this.staging.get(relative)) as T
		if (optional && !existsSync(join(this.root, relative)) && !existsSync(join(this.root, relative + ".bak"))) {
			const parent = dirname(join(this.root, relative))
			if (
				relative.endsWith("/meta.json") &&
				existsSync(parent) &&
				readdirSync(parent).some((name) => !relative.includes("/steps/") || name.startsWith("artifacts.json"))
			)
				throw new PlaybookStorageError(`Existing playbook metadata is missing: ${relative}`)
			return null
		}
		return readCopies(join(this.root, relative)).value as T
	}
	write(relative: string, value: unknown): void {
		if (!validPath(relative)) throw new Error("Invalid playbook record path")
		if (this.staging) {
			this.staging.set(relative, structuredClone(value))
			return
		}
		this.atomic(() => this.write(relative, value))
	}
	allocate(field: "nextOrder" | "nextEventId" | "nextRevision"): number {
		this.ensure()
		const state = allocation(readCopies(join(this.root, "state.json")).value),
			value = state[field]
		state[field]++
		try {
			writeCopies(join(this.root, "state.json"), envelope(state, state.nextRevision++))
		} catch (error) {
			throw new PlaybookStorageError("Playbook allocation save unavailable", { cause: error })
		}
		return value
	}
	atomic<T>(fn: () => T): T {
		this.ensure()
		if (this.staging) return fn()
		const writes = new Map<string, unknown>()
		this.staging = writes
		let result: T
		try {
			result = fn()
		} finally {
			this.staging = null
		}
		if (!writes.size) return result
		for (const op of this.pending.values())
			if (Object.keys(op.writes).some((path) => writes.has(path)))
				throw new PendingPlaybookSave(
					"An earlier playbook save is pending",
					() => {
						for (const [name, pending] of this.pending) {
							writeCopies(join(this.root, "pending", name), envelope(pending, pending.revision))
							this.apply(name, pending)
						}
						return this.atomic(fn)
					},
					null,
				)
		const revision = this.allocate("nextRevision"),
			name = randomUUID() + ".json"
		const op: Operation = {
			revision,
			writes: Object.fromEntries([...writes].map(([path, value]) => [path, envelope(value, revision)])),
		}
		this.pending.set(name, op)
		const commit = () => {
			writeCopies(join(this.root, "pending", name), envelope(op, revision))
			this.apply(name, op)
			return result
		}
		try {
			return commit()
		} catch (error) {
			this.scheduleRetry()
			throw new PendingPlaybookSave(
				"Playbook save pending; execution is paused until it is durable",
				commit,
				error,
			)
		}
	}
	directories(relative: string): string[] {
		this.ensure()
		assertRealDirectory(join(this.root, relative))
		return existsSync(join(this.root, relative))
			? readdirSync(join(this.root, relative)).filter((name) => {
					if (!/^[a-f0-9]{64}$/.test(name)) throw new PlaybookStorageError("Invalid playbook step directory")
					assertRealDirectory(join(this.root, relative, name))
					return true
				})
			: []
	}
	entries(relative: string): string[] {
		this.ensure()
		assertRealDirectory(join(this.root, relative))
		return existsSync(join(this.root, relative))
			? [
					...new Set(
						readdirSync(join(this.root, relative))
							.filter((n) => n.endsWith(".json") || n.endsWith(".json.bak"))
							.map((n) => n.replace(/\.bak$/, "")),
					),
				].sort()
			: []
	}
	/** Retire complete record directories before removing bytes; interrupted removal stays outside the inventory. */
	removeCompletedRecords(paths: string[]): void {
		this.assertAdmissionSafe()
		if (this.staging || this.deferred.size) throw new PlaybookStorageError("Playbook saves are still pending")
		const trash = join(this.root, "expired")
		assertRealDirectory(trash)
		mkdirSync(trash, { recursive: true, mode: 0o700 })
		for (const name of readdirSync(trash)) {
			if (!/^(queue|runs)-[a-f0-9]{64}$/.test(name))
				throw new PlaybookStorageError("Invalid expired playbook record")
			assertRealDirectory(join(trash, name))
			rmSync(join(trash, name), { recursive: true, force: true })
		}
		for (const path of paths) {
			if (!/^(queue|runs)\/[a-f0-9]{2}\/[a-f0-9]{64}$/.test(path))
				throw new PlaybookStorageError("Invalid playbook expiration path")
			const source = join(this.root, path)
			assertRealDirectory(source)
			const target = join(trash, path.replace(/\/[a-f0-9]{2}\//, "-"))
			renameSync(source, target)
			const meta = path + "/meta.json"
			this.queueMeta.delete(meta)
			this.runMeta.delete(meta)
			this.activeQueueMeta.delete(meta)
			this.activeRunMeta.delete(meta)
			// Publish removal durably before erasing the recoverable directory.
			for (const directory of [dirname(source), trash]) {
				const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY)
				try {
					fsyncSync(fd)
				} finally {
					closeSync(fd)
				}
			}
			rmSync(target, { recursive: true, force: true })
		}
	}
	close(): void {
		if (this.timer) clearTimeout(this.timer)
		this.ready = false
		this.loaded = false
		if (this.ownsLock) {
			rmSync(join(this.root, "writer.json"), { force: true })
			this.ownsLock = false
		}
	}
}
/** Hold the returned value/event while retrying its save, never rerun the external action. */
export async function persistPlaybookChange<T>(change: () => T, delay = 3000): Promise<T> {
	let attempt: () => unknown = change
	for (;;) {
		try {
			return attempt() as T
		} catch (error) {
			if (!(error instanceof PlaybookStorageError)) throw error
			if (error instanceof PendingPlaybookSave) attempt = error.retry
			console.warn("Retrying playbook persistence:", error.message)
			await new Promise((resolve) => setTimeout(resolve, delay))
		}
	}
}
