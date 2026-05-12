import { describe, expect, it, vi } from 'vitest'
import { createAppDb } from '../core/app-db'
import type { MemoryRecord, MemoryStore, MemoryStoreInput, MemoryStoreResult } from './store'
import {
	createWorkingMemory,
	formatWorkingMemoryContext,
} from './working-memory'

function fakeMemoryStore() {
	const records = new Map<string, MemoryRecord>()
	const store = {
		backend: 'fake',
		store: vi.fn(async (input: MemoryStoreInput): Promise<MemoryStoreResult> => {
			const id = `mem-${records.size + 1}`
			records.set(id, {
				id,
				content: input.content,
				metadata: input.metadata,
				tags: input.tags,
				created_at: 1000,
				updated_at: 1000,
			})
			return { id, content: input.content }
		}),
		get: vi.fn(async (id: string) => records.get(id) ?? null),
		delete: vi.fn(async (id: string) => {
			records.delete(id)
		}),
		stats: vi.fn(),
		list: vi.fn(),
		search: vi.fn(),
		searchSimilar: vi.fn(),
		reinforce: vi.fn(),
		diagnostics: vi.fn(() => ({ backend: 'fake' })),
	} as unknown as MemoryStore & {
		store: ReturnType<typeof vi.fn>
		get: ReturnType<typeof vi.fn>
		delete: ReturnType<typeof vi.fn>
	}
	return { store, records }
}

describe('working memory service', () => {
	it('stores semantic content in memory and the time index in app.sqlite', async () => {
		const app = createAppDb(':memory:')
		const { store } = fakeMemoryStore()

		const result = await createWorkingMemory({
			content: 'John has a project planning meeting on 2030-01-15 at 15:00 UTC.',
			userId: 'user-1',
			eventAt: 1894719600000,
			tags: ['projects'],
			metadata: { domain: 'projects' },
		}, { app, memoryStore: store, now: 1000 })

		expect(result.memory).toMatchObject({
			memoryId: 'mem-1',
			userId: 'user-1',
			status: 'active',
			eventAt: 1894719600000,
		})
		expect(store.store).toHaveBeenCalledWith({
			content: 'John has a project planning meeting on 2030-01-15 at 15:00 UTC.',
			tags: ['projects', 'working-memory'],
			metadata: {
				domain: 'projects',
				kind: 'short_term',
				memory_scope: 'working',
				event_at: '2030-01-15T15:00:00.000Z',
			},
		})
	})

	it('normalizes eventAt from epoch seconds before storing working memory', async () => {
		const app = createAppDb(':memory:')
		const { store } = fakeMemoryStore()

		const result = await createWorkingMemory({
			content: 'John has a project planning meeting on 2030-01-15 at 15:00 UTC.',
			userId: 'user-1',
			eventAt: 1894719600,
		}, { app, memoryStore: store, now: 1000 })

		expect(result.memory.eventAt).toBe(1894719600000)
		expect(store.store).toHaveBeenCalledWith(expect.objectContaining({
			metadata: expect.objectContaining({
				event_at: '2030-01-15T15:00:00.000Z',
			}),
		}))
	})

	it('formats only active working memories inside the configured rolling window', async () => {
		const app = createAppDb(':memory:')
		const { store, records } = fakeMemoryStore()
		records.set('mem-active', {
			id: 'mem-active',
			content: 'John has a project planning meeting tomorrow at 15:00 UTC.',
		})
		records.set('mem-resolved', {
			id: 'mem-resolved',
			content: 'Resolved thing',
		})
		records.set('mem-too-old', {
			id: 'mem-too-old',
			content: 'Too old for the rolling window',
		})
		records.set('mem-active-span', {
			id: 'mem-active-span',
			content: 'Recent working memory inside the past window.',
		})
		records.set('mem-too-far', {
			id: 'mem-too-far',
			content: 'Too far in the future',
		})
		const now = Date.parse('2030-01-14T12:00:00.000Z')
		app.upsertWorkingMemory({ memoryId: 'mem-active', userId: 'user-1', eventAt: now + 24 * 60 * 60 * 1000 }, 1000)
		app.upsertWorkingMemory({ memoryId: 'mem-resolved', userId: 'user-1', eventAt: now, status: 'resolved' }, 1000)
		app.upsertWorkingMemory({ memoryId: 'mem-too-old', userId: 'user-1', eventAt: now - 4 * 24 * 60 * 60 * 1000 }, 1000)
		app.upsertWorkingMemory({ memoryId: 'mem-active-span', userId: 'user-1', eventAt: now - 2 * 24 * 60 * 60 * 1000 }, 1000)
		app.upsertWorkingMemory({ memoryId: 'mem-too-far', userId: 'user-1', eventAt: now + 9 * 24 * 60 * 60 * 1000 }, 1000)

		const context = await formatWorkingMemoryContext('user-1', {
			app,
			memoryStore: store,
			now,
			settings: { workingMemoryContext: { pastDays: 3, futureDays: 8 } },
		})

		expect(context).toContain('# Working Memory')
		expect(context).toContain('John has a project planning meeting tomorrow at 15:00 UTC.')
		expect(context).toContain('Recent working memory inside the past window.')
		expect(context).not.toContain('Resolved thing')
		expect(context).not.toContain('Too old')
		expect(context).not.toContain('Too far')
	})

	it('requires eventAt so service-created working memories are time-relevant', async () => {
		const app = createAppDb(':memory:')
		const { store } = fakeMemoryStore()
		const missingEventAt = {
			content: 'Time-relevant fact',
			userId: 'user-1',
		} as Parameters<typeof createWorkingMemory>[0]

		await expect(createWorkingMemory(missingEventAt, { app, memoryStore: store, now: 1000 })).rejects.toThrow('eventAt is required')
		expect(store.store).not.toHaveBeenCalled()
	})
})
