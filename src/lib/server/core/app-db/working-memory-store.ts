import { randomUUID } from 'node:crypto'
import { encodeJson, mapProactiveAction, mapWorkingMemory } from './mappers.ts'
import type { AppStatements } from './statements'
import type {
	ProactiveAction,
	ProactiveActionInput,
	ProactiveActionRow,
	WorkingMemory,
	WorkingMemoryInput,
	WorkingMemoryPatch,
	WorkingMemoryRow,
} from './types'

const DEFAULT_ACTION_LEASE_MS = 5 * 60 * 1000

export function buildWorkingMemoryStore(stmts: AppStatements) {
	function upsertWorkingMemory(input: WorkingMemoryInput, now = Date.now()): WorkingMemory {
		stmts.upsertWorkingMemory.run({
			memoryId: input.memoryId,
			userId: input.userId,
			status: input.status ?? 'active',
			eventAt: input.eventAt ?? null,
			activeUntil: input.activeUntil ?? null,
			now,
		})
		const row = stmts.getWorkingMemory.get(input.memoryId) as WorkingMemoryRow
		return mapWorkingMemory(row)
	}

	function getWorkingMemory(memoryId: string): WorkingMemory | null {
		const row = stmts.getWorkingMemory.get(memoryId) as WorkingMemoryRow | undefined
		return row ? mapWorkingMemory(row) : null
	}

	function listActiveWorkingMemories(userId: string, now = Date.now(), limit?: number): WorkingMemory[] {
		return (stmts.listActiveWorkingMemories.all(userId, now, optionalSqlLimit(limit)) as WorkingMemoryRow[]).map(mapWorkingMemory)
	}

	function listExpiredWorkingMemories(now = Date.now(), limit = 25): WorkingMemory[] {
		return (stmts.listExpiredWorkingMemories.all(now, positiveSqlLimit(limit, 25)) as WorkingMemoryRow[]).map(mapWorkingMemory)
	}

	function updateWorkingMemory(memoryId: string, patch: WorkingMemoryPatch, now = Date.now()): WorkingMemory | null {
		const row = stmts.updateWorkingMemory.get({
			memoryId,
			status: patch.status ?? null,
			hasEventAt: Object.hasOwn(patch, 'eventAt') ? 1 : 0,
			eventAt: patch.eventAt ?? null,
			hasActiveUntil: Object.hasOwn(patch, 'activeUntil') ? 1 : 0,
			activeUntil: patch.activeUntil ?? null,
			now,
		}) as WorkingMemoryRow | undefined
		return row ? mapWorkingMemory(row) : null
	}

	function createProactiveAction(input: ProactiveActionInput, now = Date.now()): ProactiveAction {
		const id = input.id ?? randomUUID()
		stmts.insertProactiveAction.run({
			id,
			userId: input.userId,
			memoryId: input.memoryId ?? null,
			kind: input.kind.trim(),
			dueAt: input.dueAt,
			payloadJson: encodeJson(input.payload ?? {}),
			now,
		})
		const row = stmts.getProactiveAction.get(id) as ProactiveActionRow
		return mapProactiveAction(row)
	}

	function getProactiveAction(id: string): ProactiveAction | null {
		const row = stmts.getProactiveAction.get(id) as ProactiveActionRow | undefined
		return row ? mapProactiveAction(row) : null
	}

	function listProactiveActionsForMemory(memoryId: string): ProactiveAction[] {
		return (stmts.listProactiveActionsForMemory.all(memoryId) as ProactiveActionRow[]).map(mapProactiveAction)
	}

	function claimDueProactiveAction(now = Date.now(), leaseMs = DEFAULT_ACTION_LEASE_MS): ProactiveAction | null {
		const staleBefore = now - Math.max(1, Math.floor(leaseMs))
		const row = stmts.claimDueProactiveAction.get({ now, staleBefore }) as ProactiveActionRow | undefined
		return row ? mapProactiveAction(row) : null
	}

	function completeProactiveAction(id: string, now = Date.now()): ProactiveAction | null {
		const row = stmts.completeProactiveAction.get({ id, now }) as ProactiveActionRow | undefined
		return row ? mapProactiveAction(row) : null
	}

	function failProactiveAction(id: string, error: string, retryAt: number | null = null, now = Date.now()): ProactiveAction | null {
		const row = stmts.failProactiveAction.get({
			id,
			status: retryAt === null ? 'error' : 'pending',
			dueAt: retryAt ?? now,
			lastError: error,
			now,
		}) as ProactiveActionRow | undefined
		return row ? mapProactiveAction(row) : null
	}

	function cancelProactiveActionsForMemory(memoryId: string, now = Date.now()): void {
		stmts.cancelProactiveActionsForMemory.run({ memoryId, now })
	}

	return {
		upsertWorkingMemory,
		getWorkingMemory,
		listActiveWorkingMemories,
		listExpiredWorkingMemories,
		updateWorkingMemory,
		createProactiveAction,
		getProactiveAction,
		listProactiveActionsForMemory,
		claimDueProactiveAction,
		completeProactiveAction,
		failProactiveAction,
		cancelProactiveActionsForMemory,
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
