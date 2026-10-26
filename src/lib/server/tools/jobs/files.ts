import { constants, closeSync, openSync, existsSync, lstatSync, readdirSync, rmSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { writeAtomicFile, assertRealDirectory } from "../../files/atomic.ts"
import { documentSnapshot, documentPath, updateDocument } from "../../chat/document.ts"
import {
	markdownBlocks,
	serializeAction,
	parseAction,
	type StoredAction,
	type MarkdownChat,
} from "../../chat/markdown.ts"
import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { JobStorageError, jobId, parseJob, parsePayload, type Payload } from "./records.ts"
import type { JobRecord, JobStatus } from "./model.ts"

const registryKey = Symbol.for("clara.markdown-actions")
const shared = globalThis as typeof globalThis & {
	[registryKey]?: { engines: Map<string, JobFiles>; unsafe: Set<JobFiles> }
}
const registry = (shared[registryKey] ??= { engines: new Map<string, JobFiles>(), unsafe: new Set<JobFiles>() })
const engines = registry.engines
const unsafe = registry.unsafe
export const jobResourceStateAvailable = () => unsafe.size === 0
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
			unsafe.delete(files)
		}
}
const allActions = (chat: MarkdownChat) => [
	chat.actions ?? {},
	...chat.messages.map((message) => message.actions ?? {}),
]
const pending = (row: JobRecord) => ["queued", "running", "pending"].includes(row.status)
const hash = (text: string) => createHash("sha256").update(text).digest("hex")
const validPayload = (path: string) =>
	/^(args|result|comic|call-results)\.json$/.test(path) || /^iterations\/\d+\/(meta|result)\.json$/.test(path)

/** Actions live in their owning conversation; standalone work owns one small Markdown document. */
export class JobFiles {
	readonly root: string
	readonly chats: string
	private owners = new Map<string, string | null>()
	private known = new Map<string, JobRecord>()
	private activeIds = new Set<string>()
	private calls = new Map<string, string>()
	private unreadable = new Set<string>()
	private unavailable = new Map<string, { owner: string | null; fingerprint: string }>()
	private loaded = false
	private allocation = 0
	private completionListeners = new Map<string, Set<() => void>>()
	constructor(root: string) {
		this.root = root
		this.chats = join(dirname(root), "chats")
	}
	ensure(): void {
		this.load()
	}
	private standalone(id: string): string {
		if (!jobId(id)) throw new Error("Invalid action ID")
		return join(this.root, `${id}.md`)
	}
	private load(): void {
		if (this.loaded) {
			for (const [path, failed] of this.unavailable)
				if (this.fingerprint(path) !== failed.fingerprint) this.loadOwner(path, failed.owner)
			return
		}
		try {
			assertRealDirectory(this.root)
			assertRealDirectory(this.chats)
			if (existsSync(this.chats))
				for (const name of readdirSync(this.chats).filter((name) => name.endsWith(".md")))
					this.loadOwner(join(this.chats, name), name.slice(0, -3))
			if (existsSync(this.root))
				for (const name of readdirSync(this.root)) {
					if (!name.endsWith(".md")) throw new JobStorageError("Action storage requires migration")
					const id = name.slice(0, -3)
					this.loadOwner(this.standalone(id), null)
				}
			this.loaded = true
			this.updateSafety()
		} catch (error) {
			unsafe.add(this)
			throw error
		}
	}
	private fingerprint(path: string): string {
		if (!existsSync(path)) return "missing"
		const stat = lstatSync(path, { bigint: true })
		return `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
	}
	private updateSafety(): void {
		if (this.unavailable.size || this.unreadable.size) unsafe.add(this)
		else unsafe.delete(this)
	}
	private loadOwner(path: string, owner: string | null): void {
		try {
			const chat = owner === null ? null : documentSnapshot(this.chats, owner)
			const entries =
				owner === null
					? ([
							[
								path.slice(this.root.length + 1, -3),
								this.readStandalone(path.slice(this.root.length + 1, -3)),
							],
						] as const)
					: chat
						? allActions(chat).flatMap((items) => Object.entries(items))
						: []
			// Validate the whole owner before admitting any of its actions.
			const ids = new Set<string>(),
				calls = new Set<string>()
			for (const [id, action] of entries) {
				const row = parseJob(action.meta)
				if (
					row.id !== id ||
					(owner !== null && row.owner.sessionId !== owner) ||
					ids.has(id) ||
					calls.has(row.callKey) ||
					this.owners.has(id) ||
					this.calls.has(row.callKey)
				)
					throw new JobStorageError("Conflicting action ownership or identity")
				ids.add(id)
				calls.add(row.callKey)
			}
			for (const [id, action] of entries) this.inventory(id, owner, action)
			this.unavailable.delete(path)
		} catch {
			this.unavailable.set(path, { owner, fingerprint: this.fingerprint(path) })
		}
		this.updateSafety()
	}
	private inventory(id: string, owner: string | null, action: StoredAction): void {
		const row = parseJob(action.meta)
		if (row.id !== id || (owner !== null && row.owner.sessionId !== owner))
			throw new JobStorageError("Action ownership mismatch")
		if (this.owners.has(id)) throw new JobStorageError("Duplicate action ID")
		this.owners.set(id, owner)
		this.known.set(id, row)
		if (!row.archived) this.activeIds.add(id)
		const oldCall = this.calls.get(row.callKey)
		if (oldCall && oldCall !== id) throw new JobStorageError("Conflicting action call identities")
		this.calls.set(row.callKey, id)
		this.allocation = Math.max(this.allocation, row.order, row.event?.id ?? 0)
	}
	private readStandalone(id: string): StoredAction {
		assertRealDirectory(this.root)
		const path = this.standalone(id)
		const stat = lstatSync(path)
		if (!stat.isFile() || stat.isSymbolicLink()) throw new JobStorageError("Action records must be regular files")
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
		let text: string
		try {
			text = readFileSync(fd, "utf8")
		} finally {
			closeSync(fd)
		}
		const blocks = markdownBlocks(text)
		if (blocks.length !== 1 || blocks[0].kind !== "action") throw new JobStorageError("Invalid standalone action")
		const action = parseAction(blocks[0].metadata, blocks[0].body)
		return action
	}
	private action(id: string): StoredAction | null {
		this.load()
		if (!this.owners.has(id)) return null
		const owner = this.owners.get(id)!
		if (owner === null) return existsSync(this.standalone(id)) ? this.readStandalone(id) : null
		const chat = documentSnapshot(this.chats, owner)
		return chat ? (allActions(chat).flatMap((items) => (items[id] ? [items[id]] : []))[0] ?? null) : null
	}
	reserve(_kind: "order" | "event"): number {
		this.load()
		this.allocation = Math.max(this.allocation + 1, Date.now() * 1000)
		if (!Number.isSafeInteger(this.allocation)) throw new Error("Action sequence exhausted")
		return this.allocation
	}
	get(id: string): JobRecord | null {
		if (!jobId(id)) return null
		try {
			const action = this.action(id)
			if (!action && this.unavailable.size) throw new JobStorageError("Action inventory is incomplete")
			if (!action && this.known.has(id) && pending(this.known.get(id)!))
				throw new JobStorageError("Unfinished action record is missing")
			const row = action ? parseJob(action.meta) : null
			if (row) this.known.set(id, row)
			this.unreadable.delete(id)
			this.updateSafety()
			return row
		} catch (error) {
			if (this.known.has(id)) this.unreadable.add(id)
			unsafe.add(this)
			throw error
		}
	}
	list(statuses?: JobStatus[], sessionId?: string, delivery = false): JobRecord[] {
		this.load()
		return [...this.activeIds]
			.flatMap((id) => {
				let row: JobRecord | null
				try {
					row = this.get(id)
				} catch {
					return []
				}
				if (!row || row.archived) return []
				return (!statuses || statuses.includes(row.status)) &&
					(!sessionId || row.owner.sessionId === sessionId) &&
					(!delivery || (!pending(row) && row.deliveredAt === null))
					? [row]
					: []
			})
			.sort((a, b) => a.order - b.order)
	}
	requireInventory(sessionId?: string): void {
		this.load()
		if (
			[...this.unavailable.values()].some(({ owner }) => !sessionId || owner === null || owner === sessionId) ||
			[...this.unreadable].some((id) => !sessionId || this.known.get(id)?.owner.sessionId === sessionId)
		)
			throw new JobStorageError("Action inventory is unreadable")
	}
	byCall(key: string, sessionId?: string): JobRecord | null {
		this.requireInventory(sessionId)
		const id = this.calls.get(key)
		return id ? this.get(id) : null
	}
	forRun(runId: string, sessionId: string): JobRecord[] {
		this.requireInventory(sessionId)
		return [...this.known.values()]
			.filter((row) => row.owner.runId === runId && row.owner.sessionId === sessionId)
			.flatMap((row) => {
				const current = this.get(row.id)
				return current ? [current] : []
			})
	}
	eventJobs(): JobRecord[] {
		return this.list()
			.filter((row) => row.event && row.event.status !== "done")
			.sort((a, b) => a.event!.id - b.event!.id)
	}
	read(id: string, relative: string): Payload | null {
		if (!validPayload(relative)) throw new Error("Invalid action payload")
		const action = this.action(id)
		if (!action) return null
		const row = parseJob(action.meta)
		const owner = this.owners.get(id)
		const message = owner
			? documentSnapshot(this.chats, owner)?.messages.find((message) => message.id === row.owner.messageId)
			: undefined
		if (relative === "args.json" && row.input_ref) {
			const call = message?.content.parts.find(
				(part) => part.type === "tool_call" && part.id === row.input_ref!.part,
			)
			if (call?.type !== "tool_call" || hash(JSON.stringify(call.args)) !== row.input_ref.source)
				throw new JobStorageError("The action's original input was edited")
			return { revision: row.input_ref.revision, value: structuredClone(call.args) }
		}
		const saved = action.payloads[relative]
		if (!saved) return null
		const value = structuredClone(parsePayload(saved))
		if (relative === "result.json" && row.result_ref) {
			const result = message?.content.parts.find(
				(part) => part.type === "tool_result" && part.id === row.result_ref!.part,
			)
			if (result?.type !== "tool_result" || hash(result.result) !== row.result_ref.source)
				throw new JobStorageError("The action's original outcome was edited")
			for (const [field, [offset, length]] of Object.entries(row.result_ref.fields)) {
				const text = result.result.slice(offset, offset + length)
				;(value.value as Record<string, unknown>)[field] = field === "text" ? text : JSON.parse(text)
			}
		}
		return value
	}
	commit(record: JobRecord, writes: Record<string, unknown> = {}): void {
		this.load()
		parseJob(record)
		const old = this.action(record.id)
		if (old && Number(old.meta.revision) + 1 !== record.revision)
			throw new JobStorageError("Action changed concurrently")
		const action: StoredAction = {
			meta: structuredClone(record) as unknown as Record<string, unknown>,
			payloads: { ...old?.payloads },
		}
		for (const [path, value] of Object.entries(writes)) {
			if (!validPayload(path)) throw new Error("Invalid action payload")
			action.payloads[path] = { revision: record.revision, value: structuredClone(value) }
		}
		this.publish(record.id, record.owner.sessionId ?? null, action, record.owner.messageId)
	}
	private publish(id: string, owner: string | null, action: StoredAction, messageId?: number): void {
		if (owner !== null) {
			if (
				!updateDocument(this.chats, owner, (chat) => {
					for (const items of allActions(chat)) delete items[id]
					const source = chat.messages.find((message) => message.id === messageId)
					const target = source ? (source.actions ??= {}) : (chat.actions ??= {})
					target[id] = action
				})
			)
				throw new JobStorageError("Action's conversation is unavailable")
		} else {
			writeAtomicFile(this.standalone(id), serializeAction(id, action))
		}
		this.owners.set(id, owner)
		this.known.set(id, parseJob(action.meta))
		if (action.meta.archived) this.activeIds.delete(id)
		else this.activeIds.add(id)
		this.calls.set(String(action.meta.callKey), id)
	}
	removeCompleted(id: string): void {
		const stored = this.action(id)
		if (!stored) return
		const action = structuredClone(stored)
		const row = parseJob(action.meta)
		if (pending(row)) throw new Error("Only finished actions can be retired")
		const owner = this.owners.get(id)!
		if (owner === null) {
			rmSync(this.standalone(id), { force: true })
			this.owners.delete(id)
			this.activeIds.delete(id)
			this.calls.delete(row.callKey)
			return
		}
		const chat = documentSnapshot(this.chats, owner)
		if (
			chat &&
			(chat.metadata.meta.deleted ||
				(row.owner.messageId && !chat.messages.some((message) => message.id === row.owner.messageId)))
		) {
			const remaining = updateDocument(this.chats, owner, (document) => {
				for (const items of allActions(document)) delete items[id]
			})!
			if (remaining.metadata.meta.deleted && allActions(remaining).every((items) => !Object.keys(items).length))
				rmSync(documentPath(this.chats, owner))
			this.owners.delete(id)
			this.known.delete(id)
			this.activeIds.delete(id)
			this.calls.delete(row.callKey)
			return
		}
		// Keep understandable inputs/outcome in the conversation; discard temporary workflow checkpoints.
		for (const path of Object.keys(action.payloads))
			if (!["args.json", "result.json"].includes(path)) delete action.payloads[path]
		const message = chat?.messages.find((message) => message.id === row.owner.messageId)
		const call = message?.content.parts.find((part) => part.type === "tool_call" && part.id === row.callId)
		const input = action.payloads["args.json"]
		if (input && call?.type === "tool_call" && JSON.stringify(input.value) === JSON.stringify(call.args)) {
			action.meta.input_ref = { part: call.id, source: hash(JSON.stringify(call.args)), revision: input.revision }
			delete action.payloads["args.json"]
		}
		const outcome = message?.content.parts.findLast(
			(part) => part.type === "tool_result" && (part.id === `job-result:${id}` || part.id === row.callId),
		)
		const output = action.payloads["result.json"]?.value as Record<string, unknown> | undefined
		if (output && outcome?.type === "tool_result") {
			const fields: Record<string, [number, number]> = {}
			for (const field of ["text", "data", "artifacts"])
				if (output[field] !== undefined) {
					const text = field === "text" ? (output[field] as string) : JSON.stringify(output[field])
					const offset = outcome.result.indexOf(text)
					if (offset >= 0) {
						fields[field] = [offset, text.length]
						delete output[field]
					}
				}
			if (Object.keys(fields).length)
				action.meta.result_ref = { part: outcome.id, source: hash(outcome.result), fields }
		}
		action.meta.archived = true
		action.meta.resources = []
		action.meta.dependencies = []
		action.meta.event = null
		this.publish(id, owner, action, row.owner.messageId)
	}
	hasConversation(id: string): boolean {
		const chat = documentSnapshot(this.chats, id)
		return !!chat && !chat.metadata.meta.deleted
	}
	iterationIds(id: string): number[] {
		return Object.keys(this.action(id)?.payloads ?? {})
			.flatMap((path) => {
				const match = /^iterations\/(\d+)\/meta\.json$/.exec(path)
				return match ? [Number(match[1])] : []
			})
			.sort((a, b) => a - b)
	}
	onCompletion(id: string, listener: () => void): () => void {
		let listeners = this.completionListeners.get(id)
		if (!listeners) this.completionListeners.set(id, (listeners = new Set()))
		listeners.add(listener)
		return () => {
			listeners.delete(listener)
		}
	}
	notifyCompletion(id: string): void {
		for (const listener of this.completionListeners.get(id) ?? []) listener()
	}
	recover(): void {
		this.load()
	}
	close(): void {
		this.completionListeners.clear()
	}
}
