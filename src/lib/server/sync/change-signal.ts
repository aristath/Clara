import { AsyncLocalStorage } from "node:async_hooks"
import type { Database as DatabaseType } from "better-sqlite3"

/**
 * Live notification that Core's canonical state may have advanced.
 *
 * This is deliberately only a wake-up hint. Durable truth remains in Core's
 * databases and the pipe's cursor/checksum sync remains the recovery path when
 * a phone reconnects after missing any number of hints.
 */
export interface SyncAvailableSignal {
	userId: string | null
	generation: number
	entities: readonly string[]
	origin: string | null
}

export interface SyncObservedTable {
	table: string
	entity: string
	/** Message bodies change repeatedly while streaming; their run row wakes clients at completion. */
	operations?: readonly ("INSERT" | "UPDATE" | "DELETE")[]
}

type SyncAvailableListener = (signal: SyncAvailableSignal) => void

const mutationOrigin = new AsyncLocalStorage<string>()
const listeners = new Set<SyncAvailableListener>()
const pending = new Map<
	string,
	{
		userId: string | null
		entities: Set<string>
		origins: Set<string | null>
	}
>()
let generation = 0
let flushScheduled = false

/** Tag mutations initiated by one live phone so its acknowledgement path can reconcile it without an echo wake. */
export function runWithSyncMutationOrigin<T>(origin: string, operation: () => T): T {
	return mutationOrigin.run(origin, operation)
}

export function publishSyncAvailable(
	userId: string | null,
	entity: string,
	origin: string | null = mutationOrigin.getStore() ?? null,
): void {
	const key = userId ?? "*"
	const current = pending.get(key) ?? { userId, entities: new Set<string>(), origins: new Set<string | null>() }
	current.entities.add(entity)
	current.origins.add(origin)
	pending.set(key, current)
	if (flushScheduled) return
	flushScheduled = true
	queueMicrotask(flushSyncAvailable)
}

function flushSyncAvailable(): void {
	flushScheduled = false
	const batches = [...pending.values()]
	pending.clear()
	for (const batch of batches) {
		generation += 1
		// A batch may combine unrelated origins. In that case nobody is safely
		// excluded: every connection receives the hint and cursor sync deduplicates.
		const origin = batch.origins.size === 1 ? [...batch.origins][0] : null
		const signal: SyncAvailableSignal = {
			userId: batch.userId,
			generation,
			entities: [...batch.entities].sort(),
			origin,
		}
		for (const listener of listeners) listener(signal)
	}
}

export function subscribeSyncAvailable(listener: SyncAvailableListener): () => void {
	listeners.add(listener)
	return () => listeners.delete(listener)
}

/**
 * Observe canonical SQLite tables at the storage boundary. TEMP triggers keep
 * the callback connection-local: opening the database with maintenance tools
 * never depends on a Clara-specific SQL function being registered.
 */
export function installSyncAvailableTriggers(
	db: DatabaseType,
	resolveUserId: () => string | null,
	tables: readonly SyncObservedTable[],
): void {
	const existing = new Set(
		(db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all() as { name: string }[]).map(
			(row) => row.name,
		),
	)
	const observed = tables.filter(({ table }) => existing.has(table))
	if (observed.length === 0) return

	db.function("clara_sync_available", (entity: unknown) => {
		if (typeof entity === "string" && entity) publishSyncAvailable(resolveUserId(), entity)
		return 0
	})
	for (const { table, entity, operations = ["INSERT", "UPDATE", "DELETE"] } of observed) {
		if (!/^[a-z_][a-z0-9_]*$/i.test(table)) throw new Error(`invalid sync table: ${table}`)
		for (const operation of operations) {
			const trigger = `clara_sync_${table}_${operation.toLowerCase()}`
			db.exec(
				`CREATE TEMP TRIGGER IF NOT EXISTS ${trigger}
				 AFTER ${operation} ON ${table}
				 BEGIN SELECT clara_sync_available('${entity.replaceAll("'", "''")}'); END`,
			)
		}
	}
}

export function resetSyncAvailableForTests(): void {
	pending.clear()
	listeners.clear()
	flushScheduled = false
	generation = 0
}
