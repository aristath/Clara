import { afterEach, describe, expect, it, vi } from 'vitest'
import { currentUserId } from '../core/users'
import { dedupStoreMemoryRecord } from '../memory/dedup'
import { createMemoryStore } from '../memory/factory'
import {
	createWorkingMemory,
	deleteWorkingMemory,
	listWorkingMemories,
	updateWorkingMemory,
} from '../memory/working-memory'
import { formatLocalDateTime } from '$lib/local-datetime'
import { memoryTools } from './memory'

vi.mock('../core/users', () => ({
	currentUserId: vi.fn(() => 'ari'),
}))

const workingRows = vi.hoisted(() => new Set<string>(['mem-1']))
const memoryStoreMock = vi.hoisted(() => ({
	list: vi.fn(async () => ({ items: [], total: 0, source: 'mem0' })),
	searchSimilar: vi.fn(async () => []),
	queryIds: vi.fn(async (): Promise<string[]> => []),
	store: vi.fn(async () => ({ id: 'mem-generic', content: 'Stored durable memory' })),
	update: vi.fn(async (id: string, input: { content?: string; tags?: string[]; metadata?: Record<string, unknown> }) => ({
		id,
		content: input.content ?? 'Updated memory',
		tags: input.tags,
		metadata: input.metadata,
	})),
	delete: vi.fn(async () => undefined),
}))

vi.mock('../core/app-db', () => ({
	getAppHandle: vi.fn(() => ({
		getWorkingMemory: (id: string) => workingRows.has(id) ? { memoryId: id, userId: 'ari' } : null,
		upsertWorkingMemory: (input: { memoryId: string; userId: string; status?: 'active' | 'resolved'; eventAt: number; content?: string }) => ({
			memoryId: input.memoryId,
			userId: input.userId,
			status: input.status ?? 'active',
			eventAt: input.eventAt,
			eventAtLocal: formatLocalDateTime(input.eventAt),
			content: input.content ?? '',
			createdAt: 1000,
			updatedAt: 2000,
		}),
	})),
}))

vi.mock('../core/settings', () => ({
	loadSettings: vi.fn(async () => ({ model: 'test' })),
}))

vi.mock('../memory/factory', () => ({
	createMemoryStore: vi.fn(() => memoryStoreMock),
}))

vi.mock('../memory/dedup', () => ({
	dedupStoreMemoryRecord: vi.fn(async () => ({
		action: 'stored',
		status: 'stored',
		query: 'durable memory',
		candidateCount: 0,
		stored: { id: 'mem-generic' },
		reason: 'No high-confidence duplicate found.',
		candidates: [],
	})),
}))

vi.mock('../memory/working-memory', () => ({
	createWorkingMemory: vi.fn(async () => ({
		action: 'stored',
		memory: { memoryId: 'mem-1', status: 'active' },
	})),
	listWorkingMemories: vi.fn(async () => ({ memories: [] })),
	updateWorkingMemory: vi.fn(async () => ({
		memory: { memoryId: 'mem-1', status: 'active', eventAtLocal: '2026-05-11 18:00:00', content: 'Updated', createdAt: 1000, updatedAt: 2000 },
	})),
	deleteWorkingMemory: vi.fn(async () => ({
		memory: { memoryId: 'mem-1', status: 'active', eventAtLocal: '2026-05-11 18:00:00', content: 'Done', createdAt: 1000, updatedAt: 2000 },
		backendDeleted: true,
		localDeleted: true,
	})),
}))

function tool(name = 'remember_memory') {
	const found = memoryTools.find((candidate) => candidate.name === name)
	if (!found) throw new Error(`${name} tool not registered`)
	return found
}

describe('memory tools', () => {
	afterEach(() => {
		vi.useRealTimers()
		vi.clearAllMocks()
		workingRows.clear()
		workingRows.add('mem-1')
	})

	it('creates memory with a local event timestamp', async () => {
		const eventAt = new Date(2026, 4, 11, 17, 0, 0).getTime()
		vi.mocked(createWorkingMemory).mockResolvedValueOnce({
			action: 'stored',
			memory: { memoryId: 'mem-1', userId: 'ari', status: 'active', eventAt, content: 'Ari has an ophthalmologist appointment on 2026-05-11 at 17:00.', createdAt: 1000, updatedAt: 1000 },
		})
		const result = await tool().execute({
			content: 'Ari has an ophthalmologist appointment on 2026-05-11 at 17:00.',
			event_at: '2026-05-11 17:00:00',
		})

		expect(currentUserId).toHaveBeenCalled()
		expect(createWorkingMemory).toHaveBeenCalledWith({
			content: 'Ari has an ophthalmologist appointment on 2026-05-11 at 17:00.',
			userId: 'ari',
			eventAt,
		})
		expect(result).toMatchObject({
			ok: true,
			data: { action: 'stored', memory_id: 'mem-1', event_at: '2026-05-11 17:00:00' },
		})
	})

	it('stores durable memory without an event timestamp', async () => {
		const result = await tool().execute({
			content: 'Ari prefers concise answers.',
			tags: ['preference'],
		})

		expect(createMemoryStore).toHaveBeenCalled()
		expect(dedupStoreMemoryRecord).toHaveBeenCalledWith(memoryStoreMock, 'Ari prefers concise answers.', {
			tags: ['preference'],
			metadata: undefined,
			dedupFilters: undefined,
		})
		expect(result).toMatchObject({
			ok: true,
			data: { action: 'stored', memory_id: 'mem-generic' },
		})
	})

	it('passes explicit durable-memory dedup filters through remember_memory', async () => {
		await tool().execute({
			content: 'CATL synthesized research summary.',
			tags: ['securities', 'CAT.3750.AS', 'research-summary'],
			metadata: {
				domain: 'securities',
				symbol: 'CAT.3750.AS',
				kind: 'research-summary',
				primary_sector: 'securities',
			},
			dedup_filters: {
				domain: 'securities',
				symbol: 'CAT.3750.AS',
				kind: 'research-summary',
				source_task: 'analyze-universe',
			},
		})

		expect(dedupStoreMemoryRecord).toHaveBeenCalledWith(memoryStoreMock, 'CATL synthesized research summary.', {
			tags: ['securities', 'CAT.3750.AS', 'research-summary'],
			metadata: {
				domain: 'securities',
				symbol: 'CAT.3750.AS',
				kind: 'research-summary',
				primary_sector: 'securities',
			},
			dedupFilters: {
				domain: 'securities',
				symbol: 'CAT.3750.AS',
				kind: 'research-summary',
				source_task: 'analyze-universe',
			},
		})
	})

	it('stores memory without event_at as durable memory', async () => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date(2026, 4, 11, 12, 0, 0))

		const result = await tool().execute({
			content: 'A durable fact',
		})

		expect(createWorkingMemory).not.toHaveBeenCalled()
		expect(dedupStoreMemoryRecord).toHaveBeenCalled()
		expect(result).toMatchObject({
			ok: true,
			data: { action: 'stored', memory_id: 'mem-generic' },
		})
		vi.useRealTimers()
	})

	it('recovers ISO event_at with timezone semantics intact', async () => {
		const eventAt = Date.parse('2026-05-11T17:00:00.000Z')
		vi.mocked(createWorkingMemory).mockResolvedValueOnce({
			action: 'stored',
			memory: { memoryId: 'mem-1', userId: 'ari', status: 'active', eventAt, content: 'Ari has an ophthalmologist appointment on 2026-05-11 at 17:00.', createdAt: 1000, updatedAt: 1000 },
		})

		const result = await tool().execute({
			content: 'Ari has an ophthalmologist appointment on 2026-05-11 at 17:00.',
			event_at: '2026-05-11T17:00:00.000Z',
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
			reason: 'ignored no-op autonomy status instead of storing it as memory',
		})

		const result = await tool().execute({
			content: 'Autonomy check at 05:44. No action needed.',
			event_at: '2026-05-11 05:44:00',
		})

		expect(result).toMatchObject({
			ok: true,
			data: { action: 'ignored' },
		})
	})

	it('lists memories with event times for verification', async () => {
		vi.mocked(listWorkingMemories).mockResolvedValueOnce({
			memories: [{
				memoryId: 'mem-1',
				userId: 'ari',
				status: 'active',
				eventAt: new Date(2026, 4, 11, 17, 0, 0).getTime(),
				eventAtLocal: '2026-05-11 17:00:00',
				content: 'Appointment',
				createdAt: 1000,
				updatedAt: 1000,
			}],
		})

		const result = await tool('list_memories').execute({ from: '2026-05-11 00:00:00', to: '2026-05-12 00:00:00', limit: 10 })

		expect(listWorkingMemories).toHaveBeenCalledWith({
			userId: 'ari',
			status: 'all',
			from: new Date(2026, 4, 11, 0, 0, 0).getTime(),
			to: new Date(2026, 4, 12, 0, 0, 0).getTime(),
			limit: 10,
		})
		expect(result).toMatchObject({
			ok: true,
			data: { memories: [expect.objectContaining({ memory_id: 'mem-1' })] },
		})
	})

	it('recovers memory list bounds', async () => {
		const from = Date.parse('2026-05-11T08:00:00.000Z')
		const to = new Date(2026, 4, 11, 9, 30, 0).getTime()

		const result = await tool('list_memories').execute({
			from: '2026-05-11T08:00:00.000Z',
			to: '2026-05-11 09:30',
			limit: 5,
		})

		expect(listWorkingMemories).toHaveBeenCalledWith({
			userId: 'ari',
			status: 'all',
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

	it('queries memory IDs only with structured filters', async () => {
		memoryStoreMock.queryIds.mockResolvedValueOnce([
			'2abdcd7a-ef2e-483a-938d-5d3718332dfc',
			'7dbdc4f0-0bdf-4a84-890c-c48d050bdeb4',
		])

		const result = await tool('query_memory_ids').execute({
			text: 'Dassault',
			text_fields: ['data', 'textLemmatized'],
			tags_all: ['CAT.3750.AS'],
			tags_none: ['stale'],
			where: [{ field: 'kind', op: 'eq', value: 'research-summary' }],
			date_field: 'as_of',
			date_from: '2026-05-01',
			sort: [{ field: 'as_of', direction: 'desc' }, { field: 'updatedAt', direction: 'desc' }],
			limit: 500,
			offset: 100,
		})

		expect(result).toBe('["2abdcd7a-ef2e-483a-938d-5d3718332dfc","7dbdc4f0-0bdf-4a84-890c-c48d050bdeb4"]')
		expect(memoryStoreMock.queryIds).toHaveBeenCalledWith({
			text: 'Dassault',
			textFields: ['data', 'textLemmatized'],
			tagsAll: ['CAT.3750.AS'],
			tagsAny: undefined,
			tagsNone: ['stale'],
			where: [{ field: 'kind', op: 'eq', value: 'research-summary' }],
			dateField: 'as_of',
			dateFrom: '2026-05-01',
			dateTo: undefined,
			sort: [{ field: 'as_of', direction: 'desc' }, { field: 'updatedAt', direction: 'desc' }],
			limit: 500,
			offset: 100,
		})
	})

	it('updates memories by id', async () => {
		await tool('update_memory').execute({
			memory_id: 'mem-1',
			content: 'Updated',
			event_at: '2026-05-11 18:00:00',
		})

		expect(updateWorkingMemory).toHaveBeenCalledWith({
			memoryId: 'mem-1',
			userId: 'ari',
			content: 'Updated',
			eventAt: new Date(2026, 4, 11, 18, 0, 0).getTime(),
		})
	})

	it('can mark a durable memory active by adding event_at', async () => {
		workingRows.clear()
		vi.mocked(memoryStoreMock.update).mockResolvedValueOnce({
			id: 'mem-durable',
			content: 'Durable memory with a time now',
			tags: undefined,
			metadata: undefined,
		})

		const result = await tool('update_memory').execute({
			memory_id: 'mem-durable',
			content: 'Durable memory with a time now',
			event_at: '2026-05-11 18:00:00',
		})

		expect(updateWorkingMemory).not.toHaveBeenCalled()
		expect(memoryStoreMock.update).toHaveBeenCalledWith('mem-durable', { content: 'Durable memory with a time now' })
		expect(result).toMatchObject({
			ok: true,
			data: { memory: expect.objectContaining({ memory_id: 'mem-durable', event_at: '2026-05-11 18:00:00' }) },
		})
	})

	it('updates memory metadata without inventing a separate resolve action', async () => {
		workingRows.clear()
		vi.mocked(memoryStoreMock.update).mockResolvedValueOnce({
			id: 'mem-durable',
			content: 'Doctor appointment happened last week.',
			tags: undefined,
			metadata: { state: 'completed' },
		})

		const result = await tool('update_memory').execute({
			memory_id: 'mem-durable',
			metadata: { state: 'completed' },
		})

		expect(memoryStoreMock.update).toHaveBeenCalledWith('mem-durable', {
			metadata: { state: 'completed' },
		})
		expect(result).toMatchObject({
			ok: true,
			data: { memory: expect.objectContaining({ metadata: { state: 'completed' } }) },
		})
	})

	it('coerces non-string memory content instead of dropping it', async () => {
		const eventAt = new Date(2026, 4, 11, 17, 0, 0).getTime()
		vi.mocked(createWorkingMemory).mockResolvedValueOnce({
			action: 'stored',
			memory: { memoryId: 'mem-1', userId: 'ari', status: 'active', eventAt, content: '{"task":"coffee"}', createdAt: 1000, updatedAt: 1000 },
		})

		await tool().execute({
			content: { task: 'coffee' },
			event_at: '2026-05-11 17:00:00',
		})

		expect(createWorkingMemory).toHaveBeenCalledWith({
			content: '{"task":"coffee"}',
			userId: 'ari',
			eventAt,
		})
	})

	it('deletes memories by id', async () => {
		await tool('delete_memory').execute({ memory_id: 'mem-1' })

		expect(deleteWorkingMemory).toHaveBeenCalledWith({ memoryId: 'mem-1', userId: 'ari' })
	})

	it('reports partial delete truthfully when only local deletion succeeded', async () => {
		vi.mocked(deleteWorkingMemory).mockResolvedValueOnce({
			memory: { memoryId: 'mem-1', userId: 'ari', status: 'active', eventAt: 1778511600000, eventAtLocal: '2026-05-11 18:00:00', content: 'Done', createdAt: 1000, updatedAt: 2000 },
			backendDeleted: false,
			localDeleted: true,
			warning: 'Semantic memory mem-1 could not be deleted; deleted local working-memory row only: mem0 offline',
		})

		const result = await tool('delete_memory').execute({ memory_id: 'mem-1' })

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
