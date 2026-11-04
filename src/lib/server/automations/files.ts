import { createHash, randomUUID } from "node:crypto"
import { resolve } from "node:path"
import { RecordStorageError } from "../files/records"
import { automationQuery, automationQueryAsync } from "./engine"
export { RecordStorageError as AutomationStorageError } from "../files/records"
export type Collection = "rules" | "runs" | "events" | "effects"
export type AutomationMeta = Record<string, unknown> & { id: string; _bodyKeys?: string[]; _deleted?: boolean }
export class PendingAutomationSave extends RecordStorageError {
	constructor(
		readonly retry: () => unknown,
		cause: unknown,
	) {
		super("Automation save is pending; recovery will retry", { cause })
	}
}
export function relativeRecord(kind: Collection, id: string): string {
	const hash = createHash("sha256").update(id).digest("hex")
	return `${kind}/${hash.slice(0, 2)}/${hash.slice(2, 4)}/${hash}`
}
const registryKey = Symbol.for("clara.automation-files")
const shared = globalThis as typeof globalThis & { [registryKey]?: Map<string, AutomationFiles> }
const registry = (shared[registryKey] ??= new Map<string, AutomationFiles>())
export function automationFiles(root: string): AutomationFiles {
	const path = resolve(root)
	let files = registry.get(path)
	if (!files) {
		files = new AutomationFiles(path)
		registry.set(path, files)
	}
	return files
}
export function closeAutomationFiles(root?: string): void {
	for (const [path, files] of registry)
		if (!root || path === resolve(root)) {
			files.close()
		}
}
export class AutomationFiles {
	private established = false
	private readonly handle = randomUUID()
	private staging = false
	private retained = new Map<string, Record<string, unknown>>()
	private progressTimer?: ReturnType<typeof setInterval>
	private listeners = new Set<(kind: Collection) => void>()
	constructor(readonly root: string) {}
	runtimeContext(): Record<string, unknown> {
		try {
			this.ensure()
		} catch (error) {
			console.warn("Automation storage unavailable; retaining its runtime scope", this.root, error)
		}
		return {
			directory: this.root,
			handle: this.handle,
			established: this.established,
			retained: [...this.retained.values()],
		}
	}
	private settle = (ids: string[]) => {
		for (const id of ids) this.retained.delete(id)
	}
	private failure(error: unknown): never {
		if (error instanceof TypeError) throw error
		const code = (error as { code?: string }).code
		if (code !== "automation_domain")
			throw new RecordStorageError((error as Error).message || "Automation engine unavailable", { cause: error })
		throw error
	}
	private request(op: string, args: Record<string, unknown> = {}): Record<string, unknown> {
		return {
			directory: this.root,
			established: this.established,
			handle: this.handle,
			op,
			retained: [...this.retained.values()],
			...args,
		}
	}
	query<T>(op: string, args: Record<string, unknown> = {}): T {
		try {
			const value = automationQuery<T>(this.request(op, args), this.settle)
			this.observed(op)
			if (!this.staging && op !== "filesChanges" && op !== "filesBegin")
				try {
					this.progress()
				} catch {
					/* Progress cannot undo a completed operation. */
				}
			return value
		} catch (error) {
			this.failure(error)
		}
	}
	async queryAsync<T>(op: string, args: Record<string, unknown> = {}): Promise<T> {
		try {
			const value = await automationQueryAsync<T>(this.request(op, args), this.settle)
			this.observed(op)
			return value
		} catch (error) {
			this.failure(error)
		}
	}
	private observed(op: string): void {
		if (["normalizeRule", "filesChanges", "filesAbort", "close"].includes(op) || op.startsWith("execution")) return
		this.established = true
	}
	subscribe(listener: (kind: Collection) => void): () => void {
		if (!this.listeners.size) automationQuery(this.request("filesChanges"), this.settle)
		this.listeners.add(listener)
		this.progressTimer ??= setInterval(() => {
			try {
				this.progress()
			} catch {
				/* Native recovery retains the work. */
			}
		}, 3000)
		this.progressTimer.unref()
		return () => {
			this.listeners.delete(listener)
			if (!this.listeners.size) {
				clearInterval(this.progressTimer)
				this.progressTimer = undefined
			}
		}
	}
	private progress(): void {
		if (!this.listeners.size) return
		const changed = automationQuery<Collection[]>(this.request("filesChanges"), this.settle)
		for (const kind of changed)
			for (const listener of this.listeners)
				try {
					listener(kind)
				} catch {
					/* Persistence is complete. */
				}
	}

	ensure(): void {
		this.query("filesEnsure")
	}
	metadata(kind: Collection, active = false): AutomationMeta[] {
		return this.query("filesMetadata", { kind, active })
	}
	assertAvailable(): void {
		this.query("filesAvailable")
	}
	read<T>(kind: Collection, id: string): T | null {
		return this.query("filesRead", { kind, id })
	}
	put(kind: Collection, id: string, value: Record<string, unknown>, separate: string[] = []): void {
		this.atomic(() => this.query("filesPut", { kind, id, value, separate }))
	}
	remove(kind: Collection, id: string): void {
		this.atomic(() => this.query("filesRemove", { kind, id }))
	}
	atomic<T>(fn: () => T): T {
		if (this.staging) return fn()
		if (!this.query<boolean>("filesBegin"))
			throw new PendingAutomationSave(
				() => this.atomic(fn),
				new RecordStorageError("Automation transaction is busy; publication will retry"),
			)
		this.staging = true
		let result: T
		let prepared: Record<string, unknown> | null
		try {
			result = fn()
			prepared = this.query("filesPrepare")
		} catch (error) {
			try {
				this.query("filesAbort")
			} catch {
				/* Preserve the original failure. */
			}
			if (error instanceof RecordStorageError && error.message === "automation_restage")
				throw new PendingAutomationSave(() => {
					this.query("filesRecover")
					return this.atomic(fn)
				}, error)
			throw error
		} finally {
			this.staging = false
		}
		if (!prepared) return result
		const publication = prepared.name as string
		this.retained.set(publication, prepared)
		const commit = (): T => {
			if (!this.retained.has(publication)) return result
			try {
				this.query("filesCommitPrepared", { prepared })
				this.retained.delete(publication)
			} catch (error) {
				if (error instanceof RecordStorageError) throw new PendingAutomationSave(commit, error)
				throw error
			}
			return result
		}
		return commit()
	}

	close(): void {
		if (this.progressTimer) clearInterval(this.progressTimer)
		this.progressTimer = undefined
		this.query("close")
		// Pending retries still own their publications and must reuse this owner.
		if (!this.retained.size && registry.get(this.root) === this) registry.delete(this.root)
	}
}
export async function persistAutomation<T>(change: () => T, delay = 3000): Promise<T> {
	let attempt: () => unknown = change
	for (;;)
		try {
			return attempt() as T
		} catch (error) {
			if (!(error instanceof RecordStorageError)) throw error
			if (error instanceof PendingAutomationSave) attempt = error.retry
			await new Promise((resolve) => setTimeout(resolve, delay))
		}
}
