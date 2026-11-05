import { randomUUID } from "node:crypto"
import { resolve } from "node:path"
import { PlaybookStorageError } from "./records"
import { playbookQuery } from "./engine"
import { GoTransportError } from "../../core/go-engine"

type Prepared = { name: string; operation: Record<string, unknown> } | null
interface ErrorDetail {
	message: string
	cause?: ErrorDetail
}
interface Reply<T> {
	value: T
	error?: ErrorDetail & { kind: "domain" | "storage" | "pending" | "pending-before" }
	completed?: string[]
	deferred?: Record<string, unknown>[]
	owner?: string
	restoreInventory?: boolean
	inventory?: {
		directory: { path: string; id: string } | null
		revision: number
		added: string[]
		removed: string[]
	}
}
function errorCause(detail: ErrorDetail | undefined): Error | undefined {
	return detail ? new Error(detail.message, { cause: errorCause(detail.cause) }) : undefined
}
type NativeStorageError = PlaybookStorageError & { kind?: string }

export class PendingPlaybookSave extends PlaybookStorageError {
	constructor(
		message: string,
		readonly retry: () => unknown,
		cause: unknown,
	) {
		super(message, { cause })
	}
}
const registryKey = Symbol.for("clara.playbook-runtime-files")
const shared = globalThis as typeof globalThis & { [registryKey]?: Map<string, PlaybookFiles> }
const writers = (shared[registryKey] ??= new Map<string, PlaybookFiles>())
export function playbookFiles(root: string): PlaybookFiles {
	const path = resolve(root)
	let files = writers.get(path)
	if (!files) {
		files = new PlaybookFiles(path)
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

/** Owns only the synchronous callback/return-value boundary; Go owns all records. */
export class PlaybookFiles {
	readonly handle = randomUUID()
	private staging = false
	private retained = new Map<string, NonNullable<Prepared>>()
	private deferred: Record<string, unknown>[] = []
	private owner?: string
	private directory: { path: string; id: string } | null = null
	private metadata = new Set<string>()
	private inventoryRevision = 0
	constructor(readonly root: string) {}
	query<T>(op: string, request: Record<string, unknown> = {}): T {
		let reply: Reply<T>
		try {
			let restoreInventory = false
			for (;;) {
				reply = playbookQuery<Reply<T>>({
					directory: this.root,
					handle: this.handle,
					op,
					retained: [...this.retained.values()],
					deferred: this.deferred,
					...request,
					owner: this.owner,
					inventoryRevision: this.inventoryRevision,
					...(restoreInventory
						? { inventory: { directory: this.directory, metadata: [...this.metadata] } }
						: {}),
				})
				if (!reply.restoreInventory) break
				this.owner = reply.owner
				this.inventoryRevision = 0
				restoreInventory = true
			}
		} catch (cause) {
			throw new PlaybookStorageError("Playbook engine unavailable", { cause })
		}
		this.owner = reply.owner
		if (reply.inventory) {
			this.directory = reply.inventory.directory
			this.inventoryRevision = reply.inventory.revision
			for (const path of reply.inventory.added) this.metadata.add(path)
			for (const path of reply.inventory.removed) this.metadata.delete(path)
		}
		for (const name of reply.completed ?? []) this.retained.delete(name)
		if (reply.deferred) this.deferred = reply.deferred
		if (reply.error) {
			const options = { cause: errorCause(reply.error.cause) }
			if (reply.error.kind === "domain") throw new Error(reply.error.message, options)
			throw Object.assign(new PlaybookStorageError(reply.error.message, options), { kind: reply.error.kind })
		}
		return reply.value
	}
	ensure(): void {
		this.query("ensure")
	}
	call<T>(op: string, args: unknown[]): T {
		return this.query(op, { args })
	}
	atomic<T>(fn: () => T): T {
		if (this.staging) return fn()
		this.query("begin")
		this.staging = true
		let result: T
		let prepared: Prepared
		try {
			result = fn()
			prepared = this.query<Prepared>("prepare", { id: randomUUID() })
		} catch (error) {
			try {
				this.query("rollback")
			} catch {
				/* Preserve the original failure. */
			}
			if (error instanceof PlaybookStorageError && (error as NativeStorageError).kind === "pending-before")
				throw new PendingPlaybookSave(
					"An earlier playbook save is pending",
					() => {
						this.query("flush")
						return this.atomic(fn)
					},
					error,
				)
			throw error
		} finally {
			this.staging = false
		}
		if (!prepared) return result
		this.retained.set(prepared.name, prepared)
		const commit = (): T => {
			if (!this.retained.has(prepared.name)) return result
			try {
				this.query("commit", { prepared })
				this.retained.delete(prepared.name)
			} catch (error) {
				if (!(error instanceof PlaybookStorageError)) throw error
				throw new PendingPlaybookSave(
					"Playbook save pending; execution is paused until it is durable",
					commit,
					error,
				)
			}
			return result
		}
		return commit()
	}
	close(): void {
		this.query("close")
	}
}

/** Retry saving the retained result/event, without repeating the external action. */
export async function persistPlaybookChange<T>(change: () => T | Promise<T>, delay = 3000): Promise<T> {
	let attempt: () => unknown = change
	for (;;) {
		try {
			return (await attempt()) as T
		} catch (error) {
			if (!(error instanceof PlaybookStorageError) && !(error instanceof GoTransportError)) throw error
			if (error instanceof PendingPlaybookSave) attempt = error.retry
			console.warn("Retrying playbook persistence:", error.message)
			await new Promise((resolve) => setTimeout(resolve, delay))
		}
	}
}
