import { dirname, join, resolve } from "node:path"
import { getSystemErrorName } from "node:util"
import { conversationGuardedQuery } from "../../chat/state-engine.ts"
import { conversationQuery } from "../../chat/conversation-engine.ts"
import { JobStorageError } from "./records.ts"
import { GoTransportError } from "../../core/go-engine.ts"
import type { Payload } from "./records.ts"
import type { JobRecord, JobStatus, ToolJob, JobOwner } from "./model.ts"

const registryKey = Symbol.for("clara.markdown-actions")
const shared = globalThis as typeof globalThis & { [registryKey]?: Map<string, JobFiles> }
const engines = (shared[registryKey] ??= new Map<string, JobFiles>())
interface JobGuard {
	id: string
	callKey: string
	status: JobStatus
	owner: Pick<JobOwner, "sessionId" | "runId" | "parentJobId">
}
interface JobReply<T> {
	guard?: unknown
	value: T
	completed?: ToolJob[]
	error?: string
	storage?: boolean
	errno?: number
	restore?: boolean
	restoreRoots?: string[]
	retained?: Record<string, JobGuard | null>
	allocation?: number
}
export function jobResourceStateAvailable(): boolean {
	try {
		const request = { op: "job", method: "available", roots: [...engines.keys()] }
		let reply = conversationQuery<JobReply<boolean>>(request)
		if (reply.restoreRoots?.length) {
			for (const root of reply.restoreRoots) engines.get(root)?.ensure()
			reply = conversationQuery<JobReply<boolean>>(request)
		}
		return reply.value === true
	} catch {
		return false
	}
}
export function jobFiles(root: string): JobFiles {
	const key = resolve(root)
	let files = engines.get(key)
	if (!files) engines.set(key, (files = new JobFiles(key)))
	return files
}
export function closeJobFiles(root?: string): void {
	for (const [key, files] of engines)
		if (!root || key === resolve(root)) {
			files.close()
			engines.delete(key)
		}
}
/** Go owns the inventory and writes; JS retains waiters and worker-recovery guards. */
export class JobFiles {
	readonly root: string
	readonly chats: string
	private completionListeners = new Map<string, Set<(job: ToolJob) => void>>()
	private retained = new Map<string, JobGuard>()
	private allocation = 0
	constructor(root: string) {
		this.root = root
		this.chats = join(dirname(root), "chats")
	}
	request<T>(method: string, ...args: unknown[]): T {
		let reply: JobReply<T>
		try {
			const request = { op: "job", root: this.root, method, args, now: Date.now() }
			const query =
				method === "workflowPlan" || method === "toolContext" ? conversationGuardedQuery : conversationQuery
			const read = () => {
				const response = query<JobReply<T>>(request)
				return response.restore
					? query<JobReply<T>>({
							...request,
							retained: [...this.retained.values()],
							allocation: this.allocation,
						})
					: response
			}
			try {
				reply = read()
			} catch (error) {
				if (!(
					error instanceof GoTransportError &&
					error.recoverable &&
					((method === "schedule" && args[2]) || method === "runtimePlan" || method === "release")
				))
					throw error
				reply = read()
			}
		} catch (error) {
			throw new JobStorageError(error instanceof Error ? error.message : String(error))
		}
		for (const [id, guard] of Object.entries(reply.retained ?? {})) {
			if (guard) this.retained.set(id, guard)
			else this.retained.delete(id)
		}
		this.allocation = Math.max(this.allocation, reply.allocation ?? 0)
		for (const job of reply.completed ?? []) this.notifyCompletion(job)
		if (reply.error !== undefined) {
			const error = reply.storage ? new JobStorageError(reply.error) : new Error(reply.error)
			if (reply.errno !== undefined)
				Object.assign(error, { errno: reply.errno, code: getSystemErrorName(reply.errno) })
			throw error
		}
		return reply.value
	}
	ensure(): void {
		this.request("files.ensure")
	}
	get(id: string): JobRecord | null {
		return this.request("files.get", id)
	}
	list(statuses?: JobStatus[], sessionId?: string, delivery = false): JobRecord[] {
		return this.request("files.list", statuses, sessionId, delivery)
	}
	requireInventory(sessionId?: string): void {
		this.request("files.requireInventory", sessionId)
	}
	byCall(key: string, sessionId?: string): JobRecord | null {
		return this.request("files.byCall", key, sessionId)
	}
	read(id: string, relative: string): Payload | null {
		return this.request("files.read", id, relative)
	}
	commit(record: JobRecord, writes: Record<string, unknown> = {}): void {
		this.request("files.commit", record, writes)
	}
	iterationIds(id: string): number[] {
		return this.request("files.iterationIds", id)
	}
	onCompletion(id: string, listener: (job: ToolJob) => void): () => void {
		let listeners = this.completionListeners.get(id)
		if (!listeners) this.completionListeners.set(id, (listeners = new Set()))
		listeners.add(listener)
		return () => {
			listeners.delete(listener)
			if (!listeners.size && this.completionListeners.get(id) === listeners) this.completionListeners.delete(id)
		}
	}
	notifyCompletion(job: ToolJob): void {
		for (const listener of this.completionListeners.get(job.id) ?? []) listener(structuredClone(job))
	}
	close(): void {
		this.completionListeners.clear()
		this.request("close")
	}
}
