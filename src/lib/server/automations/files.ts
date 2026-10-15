import { AsyncLocalStorage } from "node:async_hooks"
import { existsSync, readdirSync, mkdirSync, readFileSync, rmSync, lstatSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { randomUUID } from "node:crypto"
import { assertRealDirectory, writeAtomicFile } from "../files/atomic.ts"
import {
	key,
	envelope,
	readCopies,
	writeCopies,
	readJson,
	RecordStorageError,
	parseCopy,
	type RecordCopy,
} from "../files/records.ts"
export { RecordStorageError as AutomationStorageError } from "../files/records.ts"
export type Collection = "rules" | "runs" | "events" | "grants" | "effects"
export type AutomationMeta = Record<string, unknown> & { id: string; _bodyKeys?: string[]; _deleted?: boolean }
interface Operation {
	revision: number
	writes: Record<string, RecordCopy>
}
export class PendingAutomationSave extends RecordStorageError {
	readonly retry: () => unknown
	constructor(retry: () => unknown, cause: unknown) {
		super("Automation save is pending; recovery will retry", { cause })
		this.retry = retry
	}
}
export const relativeRecord = (kind: Collection, id: string) => {
	const hash = key(id)
	return `${kind}/${hash.slice(0, 2)}/${hash.slice(2, 4)}/${hash}`
}
const validPath = (path: string) =>
	/^(rules|runs|events|grants|effects)\/[a-f0-9]{2}\/[a-f0-9]{2}\/[a-f0-9]{64}\/(meta|body)\.json$/.test(path)
const registryKey = Symbol.for("clara.automation-files")
const shared = globalThis as typeof globalThis & { [registryKey]?: Map<string, AutomationFiles> }
const registry = (shared[registryKey] ??= new Map<string, AutomationFiles>())
export function automationFiles(root: string, legacy?: string) {
	const path = resolve(root)
	let files = registry.get(path)
	if (!files) {
		files = new AutomationFiles(path, legacy)
		registry.set(path, files)
	}
	return files
}
export function closeAutomationFiles(root?: string) {
	for (const [path, files] of registry)
		if (!root || path === resolve(root)) {
			files.close()
			registry.delete(path)
		}
}
function identity(pid = process.pid) {
	try {
		return `${pid}:${readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ")[19]}`
	} catch {
		return String(pid)
	}
}
function operation(value: unknown): Operation {
	const op = value as Operation
	if (
		!op ||
		!Number.isSafeInteger(op.revision) ||
		op.revision < 1 ||
		!op.writes ||
		!Object.keys(op.writes).length ||
		!Object.keys(op.writes).every(validPath)
	)
		throw new RecordStorageError("Invalid automation recovery operation")
	for (const copy of Object.values(op.writes))
		if (parseCopy(copy).revision !== op.revision)
			throw new RecordStorageError("Invalid automation operation revision")
	return op
}
const kinds: Collection[] = ["rules", "runs", "events", "grants", "effects"]
export class AutomationFiles {
	readonly root: string
	private legacy?: string
	private ready = false
	private owned = false
	private indexed = false
	private index = new Map<Collection, Map<string, AutomationMeta>>()
	private active = new Map<Collection, Map<string, AutomationMeta>>()
	private eventRuns = new Map<string, string>()
	private broken = new Set<string>()
	private pending = new Map<string, Operation>()
	private stage: Map<string, unknown> | null = null
	private timer?: ReturnType<typeof setTimeout>
	private listeners = new Set<(kind: Collection) => void>()
	constructor(root: string, legacy?: string) {
		this.root = root
		this.legacy = legacy
	}
	subscribe(listener: (kind: Collection) => void) {
		this.listeners.add(listener)
		return () => this.listeners.delete(listener)
	}
	private lock() {
		if (this.owned) return
		const path = join(this.root, "writer.json")
		if (existsSync(path)) {
			const owner = readJson(path) as { pid: number; identity: string }
			if (!Number.isSafeInteger(owner.pid) || owner.pid < 1 || typeof owner.identity !== "string")
				throw new RecordStorageError("Automation writer ownership is ambiguous")
			let live = true
			try {
				process.kill(owner.pid, 0)
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ESRCH") live = false
				else throw error
			}
			if (live && identity(owner.pid) === owner.identity)
				throw new RecordStorageError("Automation storage already has a live writer")
			rmSync(path)
		}
		writeAtomicFile(path, JSON.stringify({ pid: process.pid, identity: identity() }), true)
		this.owned = true
	}
	ensure(): void {
		if (this.ready) return
		try {
			assertRealDirectory(this.root)
			const fresh = !existsSync(this.root) || readdirSync(this.root).length === 0
			if (fresh && this.legacy && existsSync(this.legacy))
				throw new RecordStorageError("Automation migration is required")
			mkdirSync(this.root, { recursive: true, mode: 0o700 })
			this.lock()
			if (!existsSync(join(this.root, "initialized"))) {
				if (this.legacy && existsSync(this.legacy))
					throw new RecordStorageError("Automation migration is incomplete")
				const allowed = new Set([...kinds, "pending", "writer.json", "state.json", "state.json.bak"])
				if (
					!readdirSync(this.root).every((name) => allowed.has(name) || name.endsWith(".tmp")) ||
					[...kinds, "pending"].some(
						(kind) => existsSync(join(this.root, kind)) && readdirSync(join(this.root, kind)).length,
					)
				)
					throw new RecordStorageError("Automation initialization is incomplete")
				for (const kind of [...kinds, "pending"])
					mkdirSync(join(this.root, kind), { recursive: true, mode: 0o700 })
				const state = join(this.root, "state.json")
				if (!existsSync(state) && !existsSync(state + ".bak"))
					writeCopies(state, envelope({ nextRevision: 1 }, 0))
				const initial = readCopies(state)
				if (initial.revision !== 0 || (initial.value as { nextRevision: number }).nextRevision !== 1)
					throw new RecordStorageError("Ambiguous automation initialization")
				writeAtomicFile(join(this.root, "initialized"), "initialized\n")
			}
			const guard = lstatSync(join(this.root, "initialized"))
			if (
				!guard.isFile() ||
				guard.isSymbolicLink() ||
				readFileSync(join(this.root, "initialized"), "utf8") !== "initialized\n"
			)
				throw new RecordStorageError("Invalid automation initialization guard")
			for (const kind of [...kinds, "pending"]) {
				assertRealDirectory(join(this.root, kind))
				if (!lstatSync(join(this.root, kind), { throwIfNoEntry: false })?.isDirectory())
					throw new RecordStorageError(`Automation ${kind} inventory is missing`)
			}
			const state = readCopies(join(this.root, "state.json")).value as { nextRevision: number }
			if (!Number.isSafeInteger(state.nextRevision) || state.nextRevision < 1)
				throw new RecordStorageError("Automation allocation is unavailable")
			this.ready = true
			this.recover()
		} catch (error) {
			this.retry()
			if (error instanceof RecordStorageError) throw error
			throw new RecordStorageError("Automation storage unavailable", { cause: error })
		}
	}
	private retry() {
		if (this.timer) return
		this.timer = setTimeout(() => {
			this.timer = undefined
			try {
				this.ensure()
				this.recover()
				this.indexed = false
				this.load()
			} catch {
				/* Retry initialization without replacing existing data. */
			}
			if (this.pending.size || this.broken.size || !this.ready) this.retry()
		}, 3000)
		this.timer.unref()
	}
	private recover() {
		const names = [
			...new Set(
				readdirSync(join(this.root, "pending"))
					.filter((name) => name.endsWith(".json") || name.endsWith(".json.bak"))
					.map((name) => name.replace(/\.bak$/, "")),
			),
		]
		for (const name of names) {
			if (!/^[a-f0-9-]+\.json$/.test(name)) throw new RecordStorageError("Unknown automation recovery entry")
			try {
				const op = operation(readCopies(join(this.root, "pending", name)).value)
				this.pending.set(name, op)
				this.apply(name, op)
			} catch (error) {
				this.broken.add(`pending/${name}`)
				console.warn("Automation recovery deferred", name, error)
				this.retry()
			}
		}
		for (const [name, op] of this.pending)
			try {
				writeCopies(join(this.root, "pending", name), envelope(op, op.revision))
				this.apply(name, op)
			} catch {
				/* Retain returned results and retry. */
			}
	}
	private indexOne(path: string, value: unknown) {
		if (!path.endsWith("/meta.json")) return
		const meta = value as AutomationMeta,
			kind = path.split("/")[0] as Collection
		if (!meta || typeof meta.id !== "string" || path !== `${relativeRecord(kind, meta.id)}/meta.json`)
			throw new RecordStorageError("Invalid automation metadata identity")
		let all = this.index.get(kind)
		if (!all) this.index.set(kind, (all = new Map<string, AutomationMeta>()))
		let active = this.active.get(kind)
		if (!active) this.active.set(kind, (active = new Map<string, AutomationMeta>()))
		if (kind === "runs") {
			const old = all.get(meta.id)
			if (old) this.eventRuns.delete(JSON.stringify([old.ruleId, old.triggerEventId]))
			if (!meta._deleted) this.eventRuns.set(JSON.stringify([meta.ruleId, meta.triggerEventId]), meta.id)
		}
		if (meta._deleted) {
			all.delete(meta.id)
			active.delete(meta.id)
		} else {
			all.set(meta.id, structuredClone(meta))
			const isActive =
				kind === "runs"
					? meta.completedAt === null
					: kind === "events"
						? meta.deliveredAt === null
						: kind === "grants"
							? meta.revoked_at === null
							: kind === "rules"
								? meta.archivedAt === null && meta.enabled === true
								: true
			if (isActive) active.set(meta.id, structuredClone(meta))
			else active.delete(meta.id)
		}
		this.broken.delete(path)
	}
	private load() {
		this.ensure()
		if (this.indexed) return
		for (const kind of kinds)
			for (const first of readdirSync(join(this.root, kind))) {
				if (!/^[a-f0-9]{2}$/.test(first)) throw new RecordStorageError("Invalid automation shard")
				assertRealDirectory(join(this.root, kind, first))
				for (const second of readdirSync(join(this.root, kind, first))) {
					if (!/^[a-f0-9]{2}$/.test(second)) throw new RecordStorageError("Invalid automation shard")
					assertRealDirectory(join(this.root, kind, first, second))
					for (const hash of readdirSync(join(this.root, kind, first, second))) {
						if (!/^[a-f0-9]{64}$/.test(hash) || !hash.startsWith(first + second))
							throw new RecordStorageError("Invalid automation inventory")
						const path = `${kind}/${first}/${second}/${hash}/meta.json`
						try {
							this.indexOne(path, readCopies(join(this.root, path)).value)
						} catch (error) {
							this.broken.add(path)
							console.warn("Automation record isolated", path, error)
							this.retry()
						}
					}
				}
			}
		this.indexed = true
	}
	findEventRun(ruleId: string, eventId: string) {
		this.load()
		for (const [path, value] of this.stage ?? []) {
			const meta = value as AutomationMeta
			if (
				path.startsWith("runs/") &&
				path.endsWith("/meta.json") &&
				!meta._deleted &&
				meta.ruleId === ruleId &&
				meta.triggerEventId === eventId
			)
				return meta.id
		}
		return this.eventRuns.get(JSON.stringify([ruleId, eventId])) ?? null
	}
	metadata(kind: Collection, active = false): AutomationMeta[] {
		this.load()
		const map = new Map((active ? this.active : this.index).get(kind))
		for (const [path, value] of this.stage ?? [])
			if (path.startsWith(kind + "/") && path.endsWith("/meta.json")) {
				const meta = value as AutomationMeta
				if (meta._deleted) map.delete(meta.id)
				else if (
					!active ||
					(kind === "runs"
						? meta.completedAt === null
						: kind === "events"
							? meta.deliveredAt === null
							: kind === "grants"
								? meta.revoked_at === null
								: kind === "rules"
									? meta.archivedAt === null && meta.enabled === true
									: true)
				)
					map.set(meta.id, meta)
				else map.delete(meta.id)
			}
		return [...map.values()].map((meta) => structuredClone(meta))
	}
	assertAvailable() {
		this.load()
		if (this.broken.size || this.pending.size)
			throw new RecordStorageError("Automation identities are unavailable; admission will retry")
	}
	read<T>(kind: Collection, id: string): T | null {
		this.ensure()
		const path = `${relativeRecord(kind, id)}/meta.json`
		if (!this.stage && [...this.pending.values()].some((op) => Object.hasOwn(op.writes, path)))
			throw new RecordStorageError("Automation record has an unfinished save; retry shortly")
		let meta: AutomationMeta
		if (this.stage?.has(path)) meta = this.stage.get(path) as AutomationMeta
		else {
			const absolute = join(this.root, path)
			if (!existsSync(absolute) && !existsSync(absolute + ".bak")) {
				if (existsSync(dirname(absolute)))
					throw new RecordStorageError("Existing automation metadata is missing")
				return null
			}
			meta = readCopies(absolute).value as AutomationMeta
		}
		if (meta.id !== id) throw new RecordStorageError("Automation identity mismatch")
		if (meta._deleted) return null
		const { _bodyKeys, ...value } = meta
		if (_bodyKeys?.length) {
			const bodyPath = `${relativeRecord(kind, id)}/body.json`,
				body = this.stage?.has(bodyPath)
					? this.stage.get(bodyPath)
					: readCopies(join(this.root, bodyPath)).value
			if (!body || typeof body !== "object" || _bodyKeys.some((key) => !Object.hasOwn(body, key)))
				throw new RecordStorageError("Automation payload is missing")
			return structuredClone({ ...value, ...body }) as T
		}
		return structuredClone(value) as T
	}
	put(kind: Collection, id: string, value: Record<string, unknown>, separate: string[] = []) {
		if (!this.stage) {
			this.atomic(() => this.put(kind, id, value, separate))
			return
		}
		const meta = { ...value, id } as AutomationMeta,
			body: Record<string, unknown> = {}
		for (const field of separate) {
			body[field] = meta[field]
			delete meta[field]
		}
		if (separate.length) {
			meta._bodyKeys = separate
			this.stage.set(`${relativeRecord(kind, id)}/body.json`, body)
		}
		this.stage.set(`${relativeRecord(kind, id)}/meta.json`, meta)
	}
	remove(kind: Collection, id: string) {
		this.atomic(() => {
			this.stage!.set(`${relativeRecord(kind, id)}/body.json`, null)
			this.stage!.set(`${relativeRecord(kind, id)}/meta.json`, { id, _deleted: true })
		})
	}
	private apply(name: string, op: Operation) {
		const changed = new Set<Collection>()
		for (const [path, record] of Object.entries(op.writes)) {
			let current: RecordCopy | undefined
			try {
				current = readCopies(join(this.root, path))
			} catch {
				/* A valid journal retains the intended complete record. */
			}
			if (current && current.revision > record.revision) continue
			if (current?.revision === record.revision && current.checksum !== record.checksum)
				throw new RecordStorageError("Conflicting automation recovery copies")
			writeCopies(join(this.root, path), record)
			this.indexOne(path, record.value)
			changed.add(path.split("/")[0] as Collection)
			if (path.endsWith("/meta.json") && (record.value as AutomationMeta)?._deleted)
				for (const file of readdirSync(dirname(join(this.root, path))))
					if (file.endsWith(".damaged")) rmSync(join(dirname(join(this.root, path)), file), { force: true })
		}
		for (const suffix of [".bak", ""]) rmSync(join(this.root, "pending", name + suffix), { force: true })
		this.pending.delete(name)
		this.broken.delete(`pending/${name}`)
		for (const kind of changed)
			for (const listener of this.listeners)
				try {
					listener(kind)
				} catch {
					/* Progress delivery does not undo persistence. */
				}
	}
	atomic<T>(fn: () => T): T {
		this.ensure()
		if (this.stage) return fn()
		const writes = new Map<string, unknown>()
		this.stage = writes
		let result: T
		try {
			result = fn()
		} finally {
			this.stage = null
		}
		if (!writes.size) return result
		if ([...this.pending.values()].some((op) => Object.keys(op.writes).some((path) => writes.has(path))))
			throw new PendingAutomationSave(() => {
				this.recover()
				return this.atomic(fn)
			}, null)
		const statePath = join(this.root, "state.json"),
			state = readCopies(statePath),
			allocation = state.value as { nextRevision: number },
			revision = allocation.nextRevision
		allocation.nextRevision++
		try {
			writeCopies(statePath, envelope(allocation, revision))
		} catch (error) {
			throw new RecordStorageError("Automation allocation save unavailable", { cause: error })
		}
		const name = randomUUID() + ".json",
			op: Operation = {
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
			this.retry()
			throw new PendingAutomationSave(commit, error)
		}
	}
	close() {
		if (this.timer) clearTimeout(this.timer)
		if (this.owned) {
			rmSync(join(this.root, "writer.json"), { force: true })
			this.owned = false
		}
		this.ready = false
		this.indexed = false
		this.index.clear()
		this.active.clear()
		this.eventRuns.clear()
	}
}
export async function persistAutomation<T>(change: () => T, delay = 3000): Promise<T> {
	let attempt: () => unknown = change
	for (;;)
		try {
			return attempt() as T
		} catch (error) {
			if (!(error instanceof RecordStorageError)) throw error
			retryObserver.getStore()?.()
			if (error instanceof PendingAutomationSave) attempt = error.retry
			await new Promise((resolve) => setTimeout(resolve, delay))
		}
}

// Preserve event order during normal execution. A retained save retry releases the
// dispatcher to unrelated events while the original action/result remains owned.
const retryObserver = new AsyncLocalStorage<() => void>()
export function automationDispatchProgress<T>(execute: () => Promise<T>) {
	let release!: () => void
	const proceed = new Promise<void>((resolve) => {
		release = resolve
	})
	const work = retryObserver.run(release, () => Promise.resolve().then(execute))
	void work.finally(release).catch(() => {
		/* work owns its error */
	})
	return { work, proceed }
}
