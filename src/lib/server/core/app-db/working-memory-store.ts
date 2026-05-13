import { mapWorkingMemory } from './mappers.ts'
import { normalizeEpochTimestampMs } from '../time.ts'
import type { AppStatements } from './statements'
import type {
	WorkingMemory,
	WorkingMemoryInput,
	WorkingMemoryListStatus,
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
			content: input.content?.trim() ?? '',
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

	function listWorkingMemories(userId: string, status: WorkingMemoryListStatus = 'active', limit?: number): WorkingMemory[] {
		return (stmts.listWorkingMemories.all({
			userId,
			status,
			limit: optionalSqlLimit(limit),
		}) as WorkingMemoryRow[]).map(mapWorkingMemory)
	}

	function updateWorkingMemory(memoryId: string, patch: WorkingMemoryPatch, now = Date.now()): WorkingMemory | null {
		const hasEventAt = Object.hasOwn(patch, 'eventAt')
		const hasContent = Object.hasOwn(patch, 'content')
		const row = stmts.updateWorkingMemory.get({
			memoryId,
			status: patch.status ?? null,
			hasEventAt: hasEventAt ? 1 : 0,
			eventAt: hasEventAt ? requiredTimestamp(patch.eventAt, 'eventAt') : null,
			hasContent: hasContent ? 1 : 0,
			content: hasContent ? patch.content?.trim() ?? '' : null,
			now,
		}) as WorkingMemoryRow | undefined
		return row ? mapWorkingMemory(row) : null
	}

	function deleteWorkingMemory(memoryId: string): boolean {
		return stmts.deleteWorkingMemory.run(memoryId).changes > 0
	}

	return {
		upsertWorkingMemory,
		getWorkingMemory,
		listActiveWorkingMemories,
		listWorkingMemories,
		updateWorkingMemory,
		deleteWorkingMemory,
	}
}

function optionalSqlLimit(limit: number | undefined): number {
	if (limit === undefined) return -1
	if (!Number.isFinite(limit)) return -1
	return Math.max(1, Math.floor(limit))
}

function requiredTimestamp(value: number | null | undefined, field: string): number {
	if (value === undefined || value === null) throw new Error(`${field} is required`)
	return normalizeEpochTimestampMs(value, field)
}
