import { randomUUID } from "node:crypto"
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { join, resolve, dirname } from "node:path"
import { assertRealDirectory, writeAtomicFile } from "../files/atomic.ts"
import {
	envelope,
	key,
	parseCopy,
	readCopies,
	readJson,
	writeCopies,
	RecordStorageError,
	type RecordCopy,
} from "../files/records.ts"
export { RecordStorageError as ContactStorageError } from "../files/records.ts"
export const devicePath = (device: string) => `devices/${key(device)}`
export const bookPath = (device: string, generation: string) => `${devicePath(device)}/books/${key(generation)}`
export const recordPath = (prefix: string, id: string) =>
	`${prefix}/${key(id).slice(0, 2)}/${key(id).slice(2, 4)}/${key(id)}`
const validPath = (path: string) =>
	/^(devices|people|links|receipts)\/[a-z0-9/.-]+\.json$/.test(path) &&
	path.split("/").every((part) => part !== ".." && part !== "." && part !== "")
interface Operation {
	revision: number
	before: Record<string, unknown>
	writes: Record<string, RecordCopy>
	cleanup: string[]
	committed?: boolean
}
function parseOperation(value: unknown): Operation {
	const op = value as Operation
	if (
		!op ||
		!Number.isSafeInteger(op.revision) ||
		op.revision < 1 ||
		!op.writes ||
		!op.before ||
		!Array.isArray(op.cleanup) ||
		!Object.keys(op.writes).every((path) => validPath(path) && Object.hasOwn(op.before, path)) ||
		!op.cleanup.every((path) => /^devices\/[a-f0-9]{64}\/books\/[a-f0-9]{64}$/.test(path))
	)
		throw new RecordStorageError("Invalid contact recovery operation")
	for (const copy of Object.values(op.writes))
		if (parseCopy(copy).revision !== op.revision) throw new RecordStorageError("Contact recovery revision mismatch")
	return op
}
export class PendingContactSave extends RecordStorageError {
	readonly retry: () => unknown
	constructor(retry: () => unknown, cause: unknown) {
		super("Contact save pending; will retry", { cause })
		this.retry = retry
	}
}
const registryKey = Symbol.for("clara.phone-contact-files")
const globalRegistry = globalThis as typeof globalThis & { [registryKey]?: Map<string, ContactFiles> }
const registry = (globalRegistry[registryKey] ??= new Map<string, ContactFiles>())
export function contactFiles(root: string, legacy?: string) {
	const path = resolve(root)
	let files = registry.get(path)
	if (!files) {
		files = new ContactFiles(path, legacy)
		registry.set(path, files)
	}
	return files
}
export function closeContactFiles(root?: string) {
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
/** One Core writer. Small redo operations retain the previous readable view until complete. */
export class ContactFiles {
	readonly root: string
	private legacy?: string
	private ready = false
	private owned = false
	private timer?: ReturnType<typeof setTimeout>
	private pending = new Map<string, Operation>()
	private unresolved = new Set<string>()
	private stage: Map<string, unknown> | null = null
	private cleanup: string[] = []
	private indexes = new Map<string, Map<string, Record<string, unknown>>>()
	constructor(root: string, legacy?: string) {
		this.root = root
		this.legacy = legacy
	}
	ensure() {
		if (this.ready) return
		try {
			assertRealDirectory(this.root)
			const fresh = !existsSync(this.root) || readdirSync(this.root).length === 0
			if (fresh && this.legacy && existsSync(this.legacy))
				throw new RecordStorageError("Phone contacts migration is required")
			mkdirSync(this.root, { recursive: true, mode: 0o700 })
			if (!this.owned) {
				const path = join(this.root, "writer.json")
				if (existsSync(path)) {
					const owner = readJson(path) as { pid: number; identity: string }
					if (!Number.isSafeInteger(owner.pid) || owner.pid < 1 || typeof owner.identity !== "string")
						throw new RecordStorageError("Ambiguous contact writer")
					let live = true
					try {
						process.kill(owner.pid, 0)
					} catch (error) {
						if ((error as NodeJS.ErrnoException).code === "ESRCH") live = false
						else throw error
					}
					if (live && identity(owner.pid) === owner.identity)
						throw new RecordStorageError("Phone contacts already have a live writer")
					rmSync(path)
				}
				writeAtomicFile(path, JSON.stringify({ pid: process.pid, identity: identity() }), true)
				this.owned = true
			}
			if (!existsSync(join(this.root, "initialized"))) {
				if (this.legacy && existsSync(this.legacy))
					throw new RecordStorageError("Phone contacts migration is incomplete")
				const allowed = new Set([
					"writer.json",
					"state.json",
					"state.json.bak",
					"devices",
					"people",
					"links",
					"receipts",
					"pending",
				])
				if (
					readdirSync(this.root).some((name) => !allowed.has(name)) ||
					["devices", "people", "links", "receipts", "pending"].some(
						(name) => existsSync(join(this.root, name)) && readdirSync(join(this.root, name)).length,
					)
				)
					throw new RecordStorageError("Ambiguous contact initialization")
				for (const name of ["devices", "people", "links", "receipts", "pending"])
					mkdirSync(join(this.root, name), { recursive: true, mode: 0o700 })
				if (!existsSync(join(this.root, "state.json")) && !existsSync(join(this.root, "state.json.bak")))
					writeCopies(join(this.root, "state.json"), envelope({ nextRevision: 1 }, 0))
				const state = readCopies(join(this.root, "state.json"))
				if (state.revision !== 0 || (state.value as { nextRevision: number }).nextRevision !== 1)
					throw new RecordStorageError("Incomplete contact initialization")
				writeAtomicFile(join(this.root, "initialized"), "initialized\n")
			}
			if (
				lstatSync(join(this.root, "initialized")).isSymbolicLink() ||
				readFileSync(join(this.root, "initialized"), "utf8") !== "initialized\n"
			)
				throw new RecordStorageError("Invalid contact initialization guard")
			for (const name of ["devices", "people", "links", "receipts", "pending"]) {
				assertRealDirectory(join(this.root, name))
				if (!lstatSync(join(this.root, name), { throwIfNoEntry: false })?.isDirectory())
					throw new RecordStorageError(`Missing contact ${name} inventory`)
			}
			const state = readCopies(join(this.root, "state.json")).value as { nextRevision: number }
			if (!Number.isSafeInteger(state.nextRevision) || state.nextRevision < 1)
				throw new RecordStorageError("Invalid contact allocation")
			this.ready = true
			this.recover()
		} catch (error) {
			this.schedule()
			if (error instanceof RecordStorageError) throw error
			throw new RecordStorageError("Phone contact storage unavailable", { cause: error })
		}
	}
	private schedule() {
		if (this.timer) return
		this.timer = setTimeout(() => {
			this.timer = undefined
			try {
				this.ensure()
				this.recover()
			} catch {
				/* Keep prior state and retry. */
			}
			if (!this.ready || this.pending.size || this.unresolved.size) this.schedule()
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
		for (const name of names)
			try {
				if (!/^[a-f0-9-]+\.json$/.test(name)) throw new Error("Invalid pending contact name")
				const op = parseOperation(readCopies(join(this.root, "pending", name)).value)
				this.pending.set(name, op)
				this.unresolved.delete(name)
			} catch (error) {
				this.unresolved.add(name)
				console.warn("Contact recovery record unavailable", name, error)
				this.schedule()
			}
		for (const [name, op] of [...this.pending].sort((a, b) => a[1].revision - b[1].revision))
			try {
				writeCopies(join(this.root, "pending", name), envelope(op, op.revision * 2 + (op.committed ? 1 : 0)))
				this.apply(name, op)
			} catch {
				this.schedule()
			}
	}
	read<T>(path: string, optional = false): T | null {
		this.ensure()
		if (!validPath(path)) throw new Error("Invalid contact path")
		if (this.stage?.has(path)) return structuredClone(this.stage.get(path)) as T | null
		if (this.unresolved.size)
			throw new RecordStorageError("Unknown contact operation; recovery must restore its identities")
		for (const op of this.pending.values())
			if (!op.committed && Object.hasOwn(op.before, path)) return structuredClone(op.before[path]) as T | null
		const absolute = join(this.root, path)
		if (!existsSync(absolute) && !existsSync(absolute + ".bak")) {
			if (optional) {
				if ((path.endsWith("/meta.json") || path.endsWith("/head.json")) && existsSync(dirname(absolute)))
					throw new RecordStorageError("Existing contact metadata is missing")
				return null
			}
			throw new RecordStorageError(`Missing contact record: ${path}`)
		}
		try {
			return readCopies(absolute).value as T | null
		} catch (error) {
			this.schedule()
			throw error
		}
	}
	write(path: string, value: unknown) {
		if (!validPath(path)) throw new Error("Invalid contact path")
		if (!this.stage) {
			this.atomic(() => this.write(path, value))
			return
		}
		this.stage.set(path, structuredClone(value))
	}
	remove(path: string) {
		this.write(path, null)
	}
	cleanupBook(path: string) {
		if (!/^devices\/[a-f0-9]{64}\/books\/[a-f0-9]{64}$/.test(path)) throw new Error("Invalid contact cleanup")
		if (!this.stage) throw new Error("Contact cleanup requires transaction")
		this.cleanup.push(path)
	}
	metadata(prefix: string): Record<string, unknown>[] {
		this.ensure()
		if (this.unresolved.size) throw new RecordStorageError("Contact inventory unavailable during recovery")
		let index = this.indexes.get(prefix)
		if (!index) {
			index = new Map()
			const walk = (relative: string) => {
				assertRealDirectory(join(this.root, relative))
				if (!existsSync(join(this.root, relative))) return
				const children = readdirSync(join(this.root, relative), { withFileTypes: true })
				if (
					/(?:contacts|scans|people|links|receipts)\/[a-f0-9]{2}\/[a-f0-9]{2}\/[a-f0-9]{64}$/.test(
						relative,
					) ||
					/\/batches\/\d{7}$/.test(relative)
				)
					this.read(relative + "/meta.json")
				for (const entry of children) {
					if (entry.isSymbolicLink()) throw new RecordStorageError("Contact inventory contains a symlink")
					const path = relative + "/" + entry.name
					if (entry.isDirectory()) walk(path)
					else if (entry.name === "meta.json") {
						const value = this.read<Record<string, unknown>>(path)
						if (value) index!.set(path, value)
					}
				}
			}
			walk(prefix)
			// Include pre-operation metadata that a partial removal made unavailable on disk.
			for (const op of this.pending.values())
				if (!op.committed)
					for (const [path, value] of Object.entries(op.before))
						if (path.startsWith(prefix + "/") && path.endsWith("/meta.json")) {
							if (value) index.set(path, value as Record<string, unknown>)
							else index.delete(path)
						}
			this.indexes.set(prefix, index)
		}
		const visible = new Map(index)
		for (const [path, value] of this.stage ?? [])
			if (path.startsWith(prefix + "/") && path.endsWith("/meta.json")) {
				if (value) visible.set(path, value as Record<string, unknown>)
				else visible.delete(path)
			}
		return [...visible.values()].map((value) => structuredClone(value))
	}
	private apply(name: string, op: Operation) {
		for (const [path, copy] of Object.entries(op.writes)) {
			let current: RecordCopy | undefined
			try {
				current = readCopies(join(this.root, path))
			} catch {
				/* Journal contains the complete intended copy. */
			}
			if (current && current.revision > copy.revision) continue
			if (current?.revision === copy.revision && current.checksum !== copy.checksum)
				throw new RecordStorageError("Conflicting contact recovery copy")
			writeCopies(join(this.root, path), copy)
			// Privacy operations retire damaged current-copy bytes as well.
			if (copy.value === null || path.endsWith("/body.json"))
				for (const file of readdirSync(dirname(join(this.root, path))))
					if (file.endsWith(".damaged")) rmSync(join(dirname(join(this.root, path)), file), { force: true })
		}
		if (!op.committed) {
			const committed = { ...op, committed: true }
			writeCopies(join(this.root, "pending", name), envelope(committed, op.revision * 2 + 1))
			op.committed = true
			this.indexes.clear()
		}
		for (const path of op.cleanup) rmSync(join(this.root, path), { recursive: true, force: true })
		for (const suffix of [".bak", ""]) rmSync(join(this.root, "pending", name + suffix), { force: true })
		this.pending.delete(name)
		this.unresolved.delete(name)
		this.indexes.clear()
	}
	atomic<T>(fn: () => T): T {
		this.ensure()
		if (this.stage) return fn()
		if (this.unresolved.size)
			throw new RecordStorageError("Contact write deferred until unknown recovery is restored")
		const writes = new Map<string, unknown>()
		this.stage = writes
		this.cleanup = []
		let result: T, cleanup: string[]
		try {
			result = fn()
			cleanup = [...this.cleanup]
		} finally {
			this.stage = null
			this.cleanup = []
		}
		if (!writes.size && !cleanup.length) return result
		const devices = new Set(
			[...writes.keys()].filter((path) => path.startsWith("devices/")).map((path) => path.split("/")[1]),
		)
		if (
			[...this.pending.values()].some((op) =>
				Object.keys(op.writes).some(
					(path) => writes.has(path) || (path.startsWith("devices/") && devices.has(path.split("/")[1])),
				),
			)
		)
			throw new PendingContactSave(() => {
				this.recover()
				return this.atomic(fn)
			}, null)
		const before = Object.fromEntries([...writes.keys()].map((path) => [path, this.read(path, true)]))
		const statePath = join(this.root, "state.json"),
			saved = readCopies(statePath),
			state = saved.value as { nextRevision: number },
			revision = state.nextRevision++
		try {
			writeCopies(statePath, envelope(state, revision))
		} catch (error) {
			throw new RecordStorageError("Contact allocation save unavailable", { cause: error })
		}
		const name = randomUUID() + ".json",
			op: Operation = {
				revision,
				before,
				writes: Object.fromEntries([...writes].map(([path, value]) => [path, envelope(value, revision)])),
				cleanup,
			}
		this.pending.set(name, op)
		const commit = () => {
			writeCopies(join(this.root, "pending", name), envelope(op, revision * 2 + (op.committed ? 1 : 0)))
			this.apply(name, op)
			return result
		}
		try {
			return commit()
		} catch (error) {
			this.schedule()
			throw new PendingContactSave(commit, error)
		}
	}
	close() {
		if (this.timer) clearTimeout(this.timer)
		if (this.owned) rmSync(join(this.root, "writer.json"), { force: true })
		this.owned = false
		this.ready = false
		this.indexes.clear()
	}
}
export async function persistContacts<T>(change: () => T, delay = 3000): Promise<T> {
	let attempt: () => unknown = change
	for (;;)
		try {
			return attempt() as T
		} catch (error) {
			if (!(error instanceof RecordStorageError)) throw error
			if (error instanceof PendingContactSave) attempt = error.retry
			await new Promise((resolve) => setTimeout(resolve, delay))
		}
}
