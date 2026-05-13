import { afterEach, describe, expect, it, vi } from 'vitest'
import { currentUserId } from '../core/users'
import {
	createWorkingMemory,
	deleteWorkingMemory,
	listWorkingMemories,
	resolveWorkingMemory,
	updateWorkingMemory,
} from '../memory/working-memory'
import { formatLocalDateTime } from '$lib/local-datetime'
import { memoryTools } from './memory'

vi.mock('../core/users', () => ({
	currentUserId: vi.fn(() => 'user-2'),
}))

vi.mock('../memory/working-memory', () => ({
	createWorkingMemory: vi.fn(async () => ({
		action: 'stored',
		memory: { memoryId: 'mem-1', status: 'active' },
	})),
	listWorkingMemories: vi.fn(async () => ({ memories: [] })),
	updateWorkingMemory: vi.fn(async () => ({
		memory: { memoryId: 'mem-1', status: 'active', eventAtLocal: '2030-01-15 18:00:00', content: 'Updated', createdAt: 1000, updatedAt: 2000 },
	})),
	resolveWorkingMemory: vi.fn(async () => ({ memoryId: 'mem-1', status: 'resolved', eventAtLocal: '2030-01-15 18:00:00', content: 'Done', createdAt: 1000, updatedAt: 2000 })),
	deleteWorkingMemory: vi.fn(async () => ({
		memory: { memoryId: 'mem-1', status: 'active', eventAtLocal: '2030-01-15 18:00:00', content: 'Done', createdAt: 1000, updatedAt: 2000 },
		backendDeleted: true,
		localDeleted: true,
	})),
}))

function tool(name = 'remember_working_memory') {
	const found = memoryTools.find((candidate) => candidate.name === name)
	if (!found) throw new Error(`${name} tool not registered`)
	return found
}

describe('memory tools', () => {
	afterEach(() => {
		vi.useRealTimers()
	})

	it('creates working memory from a local event timestamp', async () => {
		const eventAt = new Date(2030, 0, 15, 15, 0, 0).getTime()
		vi.mocked(createWorkingMemory).mockResolvedValueOnce({
			action: 'stored',
			memory: { memoryId: 'mem-1', userId: 'user-2', status: 'active', eventAt, content: 'Mary has a project planning meeting on 2030-01-15 at 15:00.', createdAt: 1000, updatedAt: 1000 },
		})
		const result = await tool().execute({
			content: 'Mary has a project planning meeting on 2030-01-15 at 15:00.',
			event_at: '2030-01-15 15:00:00',
		})

		expect(currentUserId).toHaveBeenCalled()
		expect(createWorkingMemory).toHaveBeenCalledWith({
			content: 'Mary has a project planning meeting on 2030-01-15 at 15:00.',
			userId: 'user-2',
			eventAt,
		})
		expect(result).toMatchObject({
			ok: true,
			data: { action: 'stored', memory_id: 'mem-1', event_at: '2030-01-15 15:00:00' },
		})
	})

	it('recovers missing event_at instead of rejecting the memory', async () => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date(2030, 0, 15, 12, 0, 0))
		const eventAt = new Date(2030, 0, 15, 12, 0, 0).getTime()
		vi.mocked(createWorkingMemory).mockResolvedValueOnce({
			action: 'stored',
			memory: { memoryId: 'mem-1', userId: 'user-2', status: 'active', eventAt, content: 'A time-relevant fact', createdAt: 1000, updatedAt: 1000 },
		})

		const result = await tool().execute({
			content: 'A time-relevant fact',
		})

		expect(createWorkingMemory).toHaveBeenCalledWith({
			content: 'A time-relevant fact',
			userId: 'user-2',
			eventAt,
		})
		expect(result).toMatchObject({
			ok: true,
			data: {
				warning: expect.stringContaining('missing'),
			},
		})
		vi.useRealTimers()
	})

	it('recovers ISO event_at with timezone semantics intact', async () => {
		const eventAt = Date.parse('2030-01-15T15:00:00.000Z')
		vi.mocked(createWorkingMemory).mockResolvedValueOnce({
			action: 'stored',
			memory: { memoryId: 'mem-1', userId: 'user-2', status: 'active', eventAt, content: 'Mary has a project planning meeting on 2030-01-15 at 15:00.', createdAt: 1000, updatedAt: 1000 },
		})

		const result = await tool().execute({
			content: 'Mary has a project planning meeting on 2030-01-15 at 15:00.',
			event_at: '2030-01-15T15:00:00.000Z',
		})

		expect(createWorkingMemory).toHaveBeenCalledWith(expect.objectContaining({ eventAt }))
		expect(result).toMatchObject({
			ok: true,
			data: {
				event_at: formatLocalDateTime(eventAt),
				warning: expect.stringContaining('timezone offset'),
			},
		})
	})

	it('reports ignored no-op autonomy memories as successful no-ops', async () => {
		vi.mocked(createWorkingMemory).mockResolvedValueOnce({
			action: 'ignored',
			memory: null,
			reason: 'ignored no-op autonomy status instead of storing it as working memory',
		})

		const result = await tool().execute({
			content: 'Autonomy check at 05:44. No action needed.',
			event_at: '2030-01-15 05:44:00',
		})

		expect(result).toMatchObject({
			ok: true,
			data: { action: 'ignored' },
		})
	})

	it('lists working memories for verification', async () => {
		vi.mocked(listWorkingMemories).mockResolvedValueOnce({
			memories: [{
				memoryId: 'mem-1',
				userId: 'user-2',
				status: 'active',
				eventAt: new Date(2030, 0, 15, 15, 0, 0).getTime(),
				eventAtLocal: '2030-01-15 15:00:00',
				content: 'Project meeting',
				createdAt: 1000,
				updatedAt: 1000,
			}],
		})

		const result = await tool('list_working_memories').execute({ status: 'all', limit: 10 })

		expect(listWorkingMemories).toHaveBeenCalledWith({
			userId: 'user-2',
			status: 'all',
			from: undefined,
			to: undefined,
			limit: 10,
		})
		expect(result).toMatchObject({
			ok: true,
			data: { memories: [expect.objectContaining({ memory_id: 'mem-1' })] },
		})
	})

	it('recovers list bounds and falls back from unknown list status', async () => {
		const from = Date.parse('2030-01-15T08:00:00.000Z')
		const to = new Date(2030, 0, 15, 9, 30, 0).getTime()

		const result = await tool('list_working_memories').execute({
			status: 'nonsense',
			from: '2030-01-15T08:00:00.000Z',
			to: '2030-01-15 09:30',
			limit: 5,
		})

		expect(listWorkingMemories).toHaveBeenCalledWith({
			userId: 'user-2',
			status: 'active',
			from,
			to,
			limit: 5,
		})
		expect(result).toMatchObject({
			ok: true,
			data: {
				warnings: [
					expect.stringContaining('timezone offset'),
					expect.stringContaining('omitted seconds'),
				],
			},
		})
	})

	it('updates working memories by id', async () => {
		await tool('update_working_memory').execute({
			memory_id: 'mem-1',
			content: 'Updated',
			event_at: '2030-01-15 18:00:00',
		})

		expect(updateWorkingMemory).toHaveBeenCalledWith({
			memoryId: 'mem-1',
			userId: 'user-2',
			content: 'Updated',
			eventAt: new Date(2030, 0, 15, 18, 0, 0).getTime(),
		})
	})

	it('updates working-memory status without requiring content or time', async () => {
		await tool('update_working_memory').execute({
			memory_id: 'mem-1',
			status: 'done',
		})

		expect(updateWorkingMemory).toHaveBeenCalledWith({
			memoryId: 'mem-1',
			userId: 'user-2',
			status: 'resolved',
		})
	})

	it('maps active status synonyms for working-memory updates', async () => {
		await tool('update_working_memory').execute({
			memory_id: 'mem-1',
			status: 'open',
		})

		expect(updateWorkingMemory).toHaveBeenCalledWith({
			memoryId: 'mem-1',
			userId: 'user-2',
			status: 'active',
		})
	})

	it('coerces non-string memory content instead of dropping it', async () => {
		const eventAt = new Date(2030, 0, 15, 15, 0, 0).getTime()
		vi.mocked(createWorkingMemory).mockResolvedValueOnce({
			action: 'stored',
			memory: { memoryId: 'mem-1', userId: 'user-2', status: 'active', eventAt, content: '{"task":"coffee"}', createdAt: 1000, updatedAt: 1000 },
		})

		await tool().execute({
			content: { task: 'coffee' },
			event_at: '2030-01-15 15:00:00',
		})

		expect(createWorkingMemory).toHaveBeenCalledWith({
			content: '{"task":"coffee"}',
			userId: 'user-2',
			eventAt,
		})
	})

	it('resolves and deletes working memories by id', async () => {
		await tool('resolve_working_memory').execute({ memory_id: 'mem-1' })
		await tool('delete_working_memory').execute({ memory_id: 'mem-1' })

		expect(resolveWorkingMemory).toHaveBeenCalledWith({ memoryId: 'mem-1', userId: 'user-2' })
		expect(deleteWorkingMemory).toHaveBeenCalledWith({ memoryId: 'mem-1', userId: 'user-2' })
	})

	it('reports partial delete truthfully when only local deletion succeeded', async () => {
		vi.mocked(deleteWorkingMemory).mockResolvedValueOnce({
			memory: { memoryId: 'mem-1', userId: 'user-2', status: 'active', eventAt: 1894719600000, eventAtLocal: '2030-01-15 18:00:00', content: 'Done', createdAt: 1000, updatedAt: 2000 },
			backendDeleted: false,
			localDeleted: true,
			warning: 'Semantic memory mem-1 could not be deleted; deleted local working-memory row only: mem0 offline',
		})

		const result = await tool('delete_working_memory').execute({ memory_id: 'mem-1' })

		expect(result).toMatchObject({
			ok: true,
			data: {
				action: 'deleted_locally',
				backend_deleted: false,
				local_deleted: true,
				warning: expect.stringContaining('deleted local working-memory row only'),
			},
		})
	})
})
