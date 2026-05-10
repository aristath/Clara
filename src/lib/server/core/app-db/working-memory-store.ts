import { mapWorkingMemory } from './mappers.ts'
import type { AppStatements } from './statements'
import type {
	WorkingMemory,
	WorkingMemoryInput,
	WorkingMemoryPatch,
	WorkingMemoryRow,
} from './types'

export function buildWorkingMemoryStore(stmts: AppStatements) {
	function upsertWorkingMemory(input: WorkingMemoryInput, now = Date.now()): WorkingMemory {
		const eventAt = requiredTimestamp(input.eventAt, 'eventAt')
		stmts.upsertWorkingMemory.run({
			memoryId: input.memoryId,
			userId: input.userId,
			status: input.status ?? 'active',
			eventAt,
			notifiedAt: input.notifiedAt ?? null,
			now,
		})
		const row = stmts.getWorkingMemory.get(input.memoryId) as WorkingMemoryRow
		return mapWorkingMemory(row)
	}

	function getWorkingMemory(memoryId: string): WorkingMemory | null {
		const row = stmts.getWorkingMemory.get(memoryId) as WorkingMemoryRow | undefined
		return row ? mapWorkingMemory(row) : null
	}

	function listActiveWorkingMemories(userId: string, limit?: number): WorkingMemory[] {
		return (stmts.listActiveWorkingMemories.all(userId, optionalSqlLimit(limit)) as WorkingMemoryRow[]).map(mapWorkingMemory)
	}

	function listDueWorkingMemories(now = Date.now(), limit = 25): WorkingMemory[] {
		return (stmts.listDueWorkingMemories.all(now, positiveSqlLimit(limit, 25)) as WorkingMemoryRow[]).map(mapWorkingMemory)
	}

	function updateWorkingMemory(memoryId: string, patch: WorkingMemoryPatch, now = Date.now()): WorkingMemory | null {
		const hasEventAt = Object.hasOwn(patch, 'eventAt')
		const row = stmts.updateWorkingMemory.get({
			memoryId,
			status: patch.status ?? null,
			hasEventAt: hasEventAt ? 1 : 0,
			eventAt: hasEventAt ? requiredTimestamp(patch.eventAt, 'eventAt') : null,
			hasNotifiedAt: Object.hasOwn(patch, 'notifiedAt') ? 1 : 0,
			notifiedAt: patch.notifiedAt ?? null,
			now,
		}) as WorkingMemoryRow | undefined
		return row ? mapWorkingMemory(row) : null
	}

	function markWorkingMemoryNotified(memoryId: string, now = Date.now()): WorkingMemory | null {
		return updateWorkingMemory(memoryId, { notifiedAt: now }, now)
	}

	return {
		upsertWorkingMemory,
		getWorkingMemory,
		listActiveWorkingMemories,
		listDueWorkingMemories,
		updateWorkingMemory,
		markWorkingMemoryNotified,
	}
}

function optionalSqlLimit(limit: number | undefined): number {
	if (limit === undefined) return -1
	if (!Number.isFinite(limit)) return -1
	return Math.max(1, Math.floor(limit))
}

function positiveSqlLimit(limit: number, fallback: number): number {
	if (!Number.isFinite(limit)) return fallback
	return Math.max(1, Math.floor(limit))
}

function requiredTimestamp(value: number | null | undefined, field: string): number {
	if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${field} must be a finite epoch millisecond timestamp`)
	return Math.floor(value)
}
