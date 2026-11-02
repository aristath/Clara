import { existsSync } from "node:fs"
import { join } from "node:path"
import { readChatRecord, writeChatRecord } from "../chat/file-records"
import { digest, publicationDigest } from "./record-digest"
import type { EngineDocument, MarkdownRecord, MarkdownMemoryEngine, EngineCommands } from "./markdown-engine"

export interface PendingCapture {
	owner: string
	retryAt: number
	error?: string
}
interface Alias {
	target: string
	operation?: string
	created_at?: string
	updated_at?: string
}
export interface ConsolidationTransaction {
	receipt?: { key: string; ids: string[] }
	writes: { record: MarkdownRecord & { id: string }; before?: string }[]
	retire: {
		id: string
		hash: string
		target?: string
		operation?: string
		created_at?: string
		updated_at?: string
	}[]
	capture?: string
	/** Completed organization checks, committed with the replacement records. */
	organized?: Record<string, string>
	pending?: Record<string, PendingCapture | null>
	/** Read dependencies, including the pending source; publication rejects any stale input. */
	checks?: { id: string; hash: string }[]
	/** Refreshed before pending work is acknowledged; retries finish the same publication. */
	embed?: string[]
	published?: boolean
}
interface Ledger {
	/** One bounded receipt lets an interrupted publishing agent acknowledge its completed write. */
	receipt?: { key: string; ids: string[] }
	version: 2
	pending: Record<string, PendingCapture>
	organized?: Record<string, string>
	transaction?: ConsolidationTransaction
}
const path = (root: string) => join(root, ".consolidation.json")
const locks = new Map<string, Promise<unknown>>()
export async function memoryLock<T>(root: string, work: () => T | Promise<T>): Promise<T> {
	const previous = locks.get(root) ?? Promise.resolve()
	const current = previous.catch(() => undefined).then(work)
	locks.set(root, current)
	try {
		return await current
	} finally {
		if (locks.get(root) === current) locks.delete(root)
	}
}
export function readConsolidation(root: string): Ledger {
	if (!existsSync(path(root)))
		return {
			version: 2,
			pending: Object.create(null) as Record<string, PendingCapture>,
		}
	const value = readChatRecord<Omit<Ledger, "version"> & { version: number }>(path(root))
	if (![1, 2].includes(value?.version ?? 0) || !value?.pending) throw new Error("Invalid memory consolidation ledger")
	// Both former stages are pending inputs. Already-split records are integrated as they stand.
	const pendingJob = (job: PendingCapture): PendingCapture => ({
		owner: job.owner,
		retryAt: job.retryAt,
		...(job.error ? { error: job.error } : {}),
	})
	const pending = Object.fromEntries(Object.entries(value.pending).map(([id, job]) => [id, pendingJob(job)]))
	if (value.transaction?.pending)
		value.transaction.pending = Object.fromEntries(
			Object.entries(value.transaction.pending).map(([id, job]) => [id, job ? pendingJob(job) : null]),
		)
	return {
		...value,
		version: 2,
		pending: Object.assign(Object.create(null) as Record<string, PendingCapture>, pending),
	}
}
export function writeConsolidation(root: string, ledger: Ledger): void {
	writeChatRecord(path(root), ledger)
}
function aliasPath(root: string, id: string): string {
	const hash = digest(id)
	return join(root, ".aliases", hash.slice(0, 2), hash + ".json")
}
export function readMemoryAlias(root: string, id: string): Alias | undefined {
	const file = aliasPath(root, id)
	if (!existsSync(file)) return
	const alias = readChatRecord<Alias>(file)
	if (!alias || typeof alias.target !== "string" || !alias.target) throw new Error("Invalid memory reference")
	return alias
}
export function resolveMemoryId(root: string, id: string): string {
	const start = id,
		first = readMemoryAlias(root, id)
	let alias = first
	const seen = new Set<string>()
	while (alias) {
		if (seen.has(id)) throw new Error("Circular memory reference")
		seen.add(id)
		id = alias.target
		alias = readMemoryAlias(root, id)
	}
	// Compress only a visited chain; normal reads never load a collection-wide map.
	if (first && first.target !== id) writeChatRecord(aliasPath(root, start), { ...first, target: id })
	return id
}
export function consolidatedOperation(root: string, id: string): string | undefined {
	return readMemoryAlias(root, id)?.operation
}

async function find(engine: MarkdownMemoryEngine, id: string): Promise<EngineDocument | undefined> {
	try {
		return await engine.raw("get", { id })
	} catch (error) {
		if (error && typeof error === "object" && "code" in error && error.code === "not_found") return
		throw error
	}
}
/** Finish the flushed write-ahead plan before exposing a half-completed replacement. */
export async function recoverConsolidation(
	engine: MarkdownMemoryEngine,
	ledger = readConsolidation(engine.root),
): Promise<void> {
	const tx = ledger.transaction
	if (!tx) return
	if (tx.published) return
	for (const write of tx.writes) {
		const current = await find(engine, write.record.id)
		if (current && publicationDigest(current.record) === publicationDigest(write.record)) continue
		if (write.before) {
			if (current?.hash !== write.before)
				throw new Error("Memory changed during consolidation recovery; records retained")
			await engine.raw("update", { record: write.record, expected_hash: write.before })
		} else {
			if (current) throw new Error("Consolidated memory identity conflict; records retained")
			await engine.raw("create", write.record)
		}
	}
	for (const retired of tx.retire) {
		const current = await find(engine, retired.id)
		if (current) {
			if (current.hash !== retired.hash)
				throw new Error("Memory changed during consolidation retirement; record retained")
			await engine.raw("delete", { id: retired.id, expected_hash: retired.hash })
		}
		if (retired.target)
			writeChatRecord(aliasPath(engine.root, retired.id), {
				target: retired.target,
				...(retired.operation ? { operation: retired.operation } : {}),
				created_at: retired.created_at,
				updated_at: retired.updated_at,
			})
	}
	// Network inference never belongs in read-time recovery. Published accounts remain
	// readable/editable while an embedding refresh is deferred.
	if (tx.embed?.length) {
		tx.published = true
		writeConsolidation(engine.root, ledger)
		return
	}
	finishTransaction(engine.root, ledger)
}
function finishTransaction(root: string, ledger: Ledger): void {
	const tx = ledger.transaction!
	if (tx.receipt) ledger.receipt = tx.receipt
	for (const [id, job] of Object.entries(tx.pending ?? {})) {
		if (job) ledger.pending[id] = job
		else delete ledger.pending[id]
	}
	if (tx.organized) ledger.organized = { ...ledger.organized, ...tx.organized }
	for (const retired of tx.retire) {
		if (ledger.organized) delete ledger.organized[retired.id]
		delete ledger.pending[retired.id]
	}
	delete ledger.transaction
	writeConsolidation(root, ledger)
}

export async function finishConsolidation(
	engine: MarkdownMemoryEngine,
	signal?: AbortSignal,
	beforeRequest: () => void = () => undefined,
): Promise<void> {
	const tx = await memoryLock(engine.root, async () => {
		await recoverConsolidation(engine)
		return readConsolidation(engine.root).transaction
	})
	if (!tx?.published) return
	const ids: string[] = []
	for (const id of tx.embed ?? []) if (await find(engine, id)) ids.push(id)
	if (ids.length) {
		beforeRequest()
		await engine.run("embed", { ids }, { signal })
	}
	await memoryLock(engine.root, () => {
		const ledger = readConsolidation(engine.root)
		if (!ledger.transaction) return
		if (digest(ledger.transaction) !== digest(tx)) throw new Error("Memory publication changed")
		finishTransaction(engine.root, ledger)
	})
}
export async function commitConsolidation(engine: MarkdownMemoryEngine, tx: ConsolidationTransaction): Promise<void> {
	await memoryLock(engine.root, async () => {
		await recoverConsolidation(engine)
		const ledger = readConsolidation(engine.root)
		if (ledger.transaction) throw new Error("A published revision is awaiting embedding refresh")
		if (tx.capture && !ledger.pending[tx.capture]) throw new Error("Capture is no longer pending")
		for (const input of tx.checks ?? [])
			if ((await find(engine, input.id))?.hash !== input.hash)
				throw new Error("Memory changed or was deleted; prepare its revision again")
		for (const old of tx.retire)
			if ((await engine.raw("get", { id: old.id })).hash !== old.hash)
				throw new Error("Memory changed; compare it again")
		for (const write of tx.writes) {
			const current = await find(engine, write.record.id)
			if (write.before ? current?.hash !== write.before : !!current)
				throw new Error("Memory changed; compare it again")
		}
		ledger.transaction = tx
		writeConsolidation(engine.root, ledger)
		await recoverConsolidation(engine, ledger)
	})
}

export async function memoryOperation<C extends keyof EngineCommands>(
	engine: MarkdownMemoryEngine,
	command: C,
	input: EngineCommands[C][0],
	options: { signal?: AbortSignal; timeoutMs?: number },
	owner?: string,
): Promise<EngineCommands[C][1]> {
	return memoryLock(engine.root, async () => {
		options.signal?.throwIfAborted()
		await recoverConsolidation(engine)
		let value = input
		if (command === "create" && owner) {
			const record = input as MarkdownRecord
			if (record.id) {
				const ledger = readConsolidation(engine.root)
				if (!readMemoryAlias(engine.root, record.id)) {
					if (!ledger.pending[record.id] && !(await find(engine, record.id)))
						ledger.pending[record.id] = { owner, retryAt: 0 }
					writeConsolidation(engine.root, ledger)
				}
			}
		}
		if (value && typeof value === "object") {
			const object = value
			if (
				command === "create" &&
				"id" in object &&
				typeof object.id === "string" &&
				resolveMemoryId(engine.root, object.id) !== object.id
			)
				throw new Error("A retired memory ID cannot be recreated")
			if (command !== "create" && "id" in object && typeof object.id === "string")
				value = { ...value, id: resolveMemoryId(engine.root, object.id) }
			if (
				"record" in object &&
				object.record &&
				typeof object.record === "object" &&
				"id" in object.record &&
				typeof object.record.id === "string"
			)
				value = { ...value, record: { ...object.record, id: resolveMemoryId(engine.root, object.record.id) } }
			if (command === "get-many") {
				const { ids } = input as EngineCommands["get-many"][0]
				const targets = ids.map((id) => resolveMemoryId(engine.root, id))
				if (targets.every((id, index) => id === ids[index])) return engine.raw("get-many", { ids }, options)
				const result = await engine.raw("get-many", { ids: [...new Set(targets)] }, options)
				const byId = new Map(result.items.map((doc) => [doc.record.id, doc]))
				return {
					...result,
					items: ids.flatMap((id, index) => {
						const doc = byId.get(targets[index])
						return doc ? [{ ...doc, ...(id !== targets[index] ? { requested_id: id } : {}) }] : []
					}),
					missing: ids.filter((_, index) => !byId.has(targets[index])),
				}
			}
			if (command === "query" && "ids" in object && Array.isArray(object.ids))
				value = { ...value, ids: object.ids.map((id) => resolveMemoryId(engine.root, id)) }
		}
		let result: EngineCommands[C][1]
		try {
			result = await engine.raw(command, value, options)
		} catch (error) {
			if (command === "create" && owner) {
				const id = (value as MarkdownRecord).id!
				if (!(await find(engine, id))) {
					const ledger = readConsolidation(engine.root)
					delete ledger.pending[id]
					writeConsolidation(engine.root, ledger)
				}
			}
			throw error
		}
		if (command === "delete") {
			const ledger = readConsolidation(engine.root)
			const id = (value as { id: string }).id
			if (ledger.pending[id]) {
				delete ledger.pending[id]
				writeConsolidation(engine.root, ledger)
			}
		}
		if (command === "update" && owner) {
			const ledger = readConsolidation(engine.root)
			const id = (value as EngineCommands["update"][0]).record.id!
			ledger.pending[id] = { owner, retryAt: 0 }
			// An older publication must not acknowledge an edit made during its embedding refresh.
			if (ledger.transaction?.pending) delete ledger.transaction.pending[id]
			writeConsolidation(engine.root, ledger)
		}
		return result
	})
}
