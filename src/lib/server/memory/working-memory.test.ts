import { describe, expect, it, vi } from 'vitest'
import { createAppDb } from '../core/app-db'
import { formatLocalDateTime } from '$lib/local-datetime'
import type { MemoryRecord, MemoryStore, MemoryStoreInput, MemoryStoreResult } from './store'
import { llmString } from '../llm/strings'
import {
	createWorkingMemory,
	deleteWorkingMemory,
	formatWorkingMemoryContext,
	listWorkingMemories,
	resolveWorkingMemory,
	updateWorkingMemory,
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
		update: vi.fn(async (id: string, input: { content: string }) => {
			const existing = records.get(id)
			if (!existing) return null
			const updated = {
				...existing,
				content: input.content,
				updated_at: 2000,
			}
			records.set(id, updated)
			return updated
		}),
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
		update: ReturnType<typeof vi.fn>
		delete: ReturnType<typeof vi.fn>
	}
	return { store, records }
}

describe('working memory service', () => {
	it('stores semantic content in memory and the time index in app.sqlite', async () => {
		const app = createAppDb(':memory:')
		const { store } = fakeMemoryStore()

		const result = await createWorkingMemory({
			content: 'Ari has an ophthalmologist appointment on 2026-05-11 at 17:00.',
			userId: 'ari',
			eventAt: 1778511600000,
			tags: ['health'],
			metadata: { domain: 'health' },
		}, { app, memoryStore: store, now: 1000 })

		expect(result).toMatchObject({ action: 'stored' })
		expect(result.memory).toMatchObject({
			memoryId: 'mem-1',
			userId: 'ari',
			status: 'active',
			eventAt: 1778511600000,
			content: 'Ari has an ophthalmologist appointment on 2026-05-11 at 17:00.',
		})
		expect(store.store).toHaveBeenCalledWith({
			content: 'Ari has an ophthalmologist appointment on 2026-05-11 at 17:00.',
			tags: ['health', 'working-memory'],
			metadata: {
				domain: 'health',
				kind: 'short_term',
				memory_scope: 'working',
				event_at: '2026-05-11T15:00:00.000Z',
				event_at_local: formatLocalDateTime(1778511600000),
			},
		})
	})

	it('keeps a local working-memory row when the semantic backend is unavailable', async () => {
		const app = createAppDb(':memory:')
		const { store } = fakeMemoryStore()
		vi.mocked(store.store).mockRejectedValueOnce(new Error('mem0 offline'))

		const result = await createWorkingMemory({
			content: 'Buy coffee at 13:00.',
			userId: 'ari',
			eventAt: 1778511600000,
		}, { app, memoryStore: store, now: 1000 })

		expect(result).toMatchObject({
			action: 'stored',
			warning: expect.stringContaining('local time index'),
		})
		expect(result.memory?.memoryId).toMatch(/^wm-/)
		expect(app.listActiveWorkingMemories('ari')).toMatchObject([{
			memoryId: result.memory?.memoryId,
			content: 'Buy coffee at 13:00.',
		}])
	})

	it('normalizes eventAt from epoch seconds before storing working memory', async () => {
		const app = createAppDb(':memory:')
		const { store } = fakeMemoryStore()

		const result = await createWorkingMemory({
			content: 'Ari has an ophthalmologist appointment on 2026-05-11 at 17:00.',
			userId: 'ari',
			eventAt: 1778511600,
		}, { app, memoryStore: store, now: 1000 })

		expect(result.memory?.eventAt).toBe(1778511600000)
		expect(store.store).toHaveBeenCalledWith(expect.objectContaining({
			metadata: expect.objectContaining({
				event_at: '2026-05-11T15:00:00.000Z',
			}),
		}))
	})

	it('formats only active working memories inside the configured rolling window', async () => {
		const app = createAppDb(':memory:')
		const { store, records } = fakeMemoryStore()
		records.set('mem-active', {
			id: 'mem-active',
			content: 'Ari has an ophthalmologist appointment tomorrow at 17:00.',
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
		const now = Date.parse('2026-05-10T12:00:00.000Z')
		app.upsertWorkingMemory({ memoryId: 'mem-active', userId: 'ari', eventAt: now + 24 * 60 * 60 * 1000 }, 1000)
		app.upsertWorkingMemory({ memoryId: 'mem-resolved', userId: 'ari', eventAt: now, status: 'resolved' }, 1000)
		app.upsertWorkingMemory({ memoryId: 'mem-too-old', userId: 'ari', eventAt: now - 4 * 24 * 60 * 60 * 1000 }, 1000)
		app.upsertWorkingMemory({ memoryId: 'mem-active-span', userId: 'ari', eventAt: now - 2 * 24 * 60 * 60 * 1000 }, 1000)
		app.upsertWorkingMemory({ memoryId: 'mem-too-far', userId: 'ari', eventAt: now + 9 * 24 * 60 * 60 * 1000 }, 1000)

		const context = await formatWorkingMemoryContext('ari', {
			app,
			memoryStore: store,
			now,
			settings: { workingMemoryContext: { pastDays: 3, futureDays: 8 } },
		})

		expect(context).toContain(llmString('memory.time_relevant.heading'))
		expect(context).toContain('Ari has an ophthalmologist appointment tomorrow at 17:00.')
		expect(context).toContain('Recent working memory inside the past window.')
		expect(context).not.toContain('Resolved thing')
		expect(context).not.toContain('Too old')
		expect(context).not.toContain('Too far')
	})

	it('uses the local content snapshot when memory lookup fails during context formatting', async () => {
		const app = createAppDb(':memory:')
		const { store } = fakeMemoryStore()
		vi.mocked(store.get).mockRejectedValue(new Error('mem0 offline'))
		const now = Date.parse('2026-05-10T12:00:00.000Z')
		app.upsertWorkingMemory({
			memoryId: 'mem-local',
			userId: 'ari',
			eventAt: now,
			content: 'Local fallback content.',
		}, 1000)

		const context = await formatWorkingMemoryContext('ari', {
			app,
			memoryStore: store,
			now,
		})

		expect(context).toContain('Local fallback content.')
	})

	it('requires eventAt so service-created working memories are time-relevant', async () => {
		const app = createAppDb(':memory:')
		const { store } = fakeMemoryStore()
		const missingEventAt = {
			content: 'Time-relevant fact',
			userId: 'ari',
		} as Parameters<typeof createWorkingMemory>[0]

		await expect(createWorkingMemory(missingEventAt, { app, memoryStore: store, now: 1000 })).rejects.toThrow('eventAt is required')
		expect(store.store).not.toHaveBeenCalled()
	})

	it('ignores no-op autonomy status memories without failing', async () => {
		const app = createAppDb(':memory:')
		const { store } = fakeMemoryStore()

		const result = await createWorkingMemory({
			content: 'Autonomy check at 05:44. No action needed and no user notification.',
			userId: 'ari',
			eventAt: 1778511600000,
		}, { app, memoryStore: store, now: 1000 })

		expect(result).toMatchObject({
			action: 'ignored',
			memory: null,
		})
		expect(store.store).not.toHaveBeenCalled()
	})

	it('lists working memories with content and local event times', async () => {
		const app = createAppDb(':memory:')
		const { store, records } = fakeMemoryStore()
		records.set('mem-1', { id: 'mem-1', content: 'Buy coffee.' })
		const eventAt = new Date(2026, 4, 13, 13, 0, 0).getTime()
		app.upsertWorkingMemory({ memoryId: 'mem-1', userId: 'ari', eventAt }, 1000)

		const result = await listWorkingMemories({ userId: 'ari' }, { app, memoryStore: store })

		expect(result.memories).toMatchObject([{
			memoryId: 'mem-1',
			status: 'active',
			eventAtLocal: '2026-05-13 13:00:00',
			content: 'Buy coffee.',
		}])
	})

	it('lists working memories by status and event bounds', async () => {
		const app = createAppDb(':memory:')
		const { store, records } = fakeMemoryStore()
		const base = new Date(2026, 4, 13, 8, 0, 0).getTime()
		records.set('mem-active-early', { id: 'mem-active-early', content: 'Early active.' })
		records.set('mem-active-window', { id: 'mem-active-window', content: 'Window active.' })
		records.set('mem-resolved-window', { id: 'mem-resolved-window', content: 'Window resolved.' })
		records.set('mem-active-late', { id: 'mem-active-late', content: 'Late active.' })
		app.upsertWorkingMemory({ memoryId: 'mem-active-early', userId: 'ari', eventAt: base - 60_000 }, 1000)
		app.upsertWorkingMemory({ memoryId: 'mem-active-window', userId: 'ari', eventAt: base }, 1000)
		app.upsertWorkingMemory({ memoryId: 'mem-resolved-window', userId: 'ari', eventAt: base + 60_000, status: 'resolved' }, 1000)
		app.upsertWorkingMemory({ memoryId: 'mem-active-late', userId: 'ari', eventAt: base + 120_000 }, 1000)

		const active = await listWorkingMemories({
			userId: 'ari',
			from: base,
			to: base + 60_000,
		}, { app, memoryStore: store })
		const all = await listWorkingMemories({
			userId: 'ari',
			status: 'all',
			from: base,
			to: base + 60_000,
		}, { app, memoryStore: store })

		expect(active.memories.map((memory) => memory.memoryId)).toEqual(['mem-active-window'])
		expect(all.memories.map((memory) => memory.memoryId)).toEqual(['mem-active-window', 'mem-resolved-window'])
	})

	it('updates timing in place and resolves memories', async () => {
		const app = createAppDb(':memory:')
		const { store, records } = fakeMemoryStore()
		records.set('mem-1', { id: 'mem-1', content: 'Buy coffee.' })
		app.upsertWorkingMemory({ memoryId: 'mem-1', userId: 'ari', eventAt: 1778511600000 }, 1000)

		const updated = await updateWorkingMemory({
			memoryId: 'mem-1',
			userId: 'ari',
			eventAt: 1778598000000,
		}, { app, memoryStore: store, now: 2000 })
		expect(updated.memory).toMatchObject({
			memoryId: 'mem-1',
			eventAt: 1778598000000,
			status: 'active',
		})

		const resolved = await resolveWorkingMemory({ memoryId: 'mem-1', userId: 'ari' }, { app, memoryStore: store, now: 3000 })
		expect(resolved).toMatchObject({
			memoryId: 'mem-1',
			status: 'resolved',
		})
	})

	it('resolves a memory when content is intentionally cleared', async () => {
		const app = createAppDb(':memory:')
		const { store, records } = fakeMemoryStore()
		records.set('mem-1', { id: 'mem-1', content: 'Buy coffee.' })
		app.upsertWorkingMemory({
			memoryId: 'mem-1',
			userId: 'ari',
			eventAt: 1778511600000,
			content: 'Buy coffee.',
		}, 1000)

		const result = await updateWorkingMemory({
			memoryId: 'mem-1',
			userId: 'ari',
			content: '',
		}, { app, memoryStore: store, now: 2000 })

		expect(result.memory).toMatchObject({
			memoryId: 'mem-1',
			status: 'resolved',
			content: 'Buy coffee.',
		})
		expect(app.listActiveWorkingMemories('ari')).toEqual([])
	})

	it('updates content edits in place', async () => {
		const app = createAppDb(':memory:')
		const { store, records } = fakeMemoryStore()
		records.set('mem-1', { id: 'mem-1', content: 'Buy coffee.' })
		app.upsertWorkingMemory({ memoryId: 'mem-1', userId: 'ari', eventAt: 1778511600000, content: 'Buy coffee.' }, 1000)

		const result = await updateWorkingMemory({
			memoryId: 'mem-1',
			userId: 'ari',
			content: 'Buy coffee and filters.',
		}, { app, memoryStore: store, now: 2000 })

		expect(result.memory).toMatchObject({
			memoryId: 'mem-1',
			status: 'active',
			content: 'Buy coffee and filters.',
		})
		expect(store.update).toHaveBeenCalledWith('mem-1', { content: 'Buy coffee and filters.' })
		expect(store.delete).not.toHaveBeenCalled()
		expect(app.listActiveWorkingMemories('ari')).toMatchObject([{ memoryId: 'mem-1', content: 'Buy coffee and filters.' }])
	})

	it('keeps content updates honest when semantic update fails', async () => {
		const app = createAppDb(':memory:')
		const { store, records } = fakeMemoryStore()
		records.set('mem-1', { id: 'mem-1', content: 'Buy coffee.' })
		vi.mocked(store.update).mockRejectedValueOnce(new Error('mem0 update failed'))
		app.upsertWorkingMemory({ memoryId: 'mem-1', userId: 'ari', eventAt: 1778511600000, content: 'Buy coffee.' }, 1000)

		const result = await updateWorkingMemory({
			memoryId: 'mem-1',
			userId: 'ari',
			content: 'Buy coffee and filters.',
		}, { app, memoryStore: store, now: 2000 })

		expect(result.memory).toMatchObject({
			memoryId: 'mem-1',
			status: 'active',
			content: 'Buy coffee and filters.',
		})
		expect(result.warning).toContain('could not be updated')
	})

	it('deletes the backend memory and removes the working-memory index row', async () => {
		const app = createAppDb(':memory:')
		const { store, records } = fakeMemoryStore()
		records.set('mem-1', { id: 'mem-1', content: 'Buy coffee.' })
		app.upsertWorkingMemory({ memoryId: 'mem-1', userId: 'ari', eventAt: 1778511600000 }, 1000)

		const result = await deleteWorkingMemory({ memoryId: 'mem-1', userId: 'ari' }, { app, memoryStore: store, now: 2000 })

		expect(result).toMatchObject({
			backendDeleted: true,
			localDeleted: true,
			memory: {
				memoryId: 'mem-1',
				status: 'active',
			},
		})
		expect(store.delete).toHaveBeenCalledWith('mem-1')
		expect(app.getWorkingMemory('mem-1')).toBeNull()
		expect(app.listActiveWorkingMemories('ari')).toEqual([])
	})

	it('deletes locally even when backend delete fails', async () => {
		const app = createAppDb(':memory:')
		const { store, records } = fakeMemoryStore()
		records.set('mem-1', { id: 'mem-1', content: 'Buy coffee.' })
		vi.mocked(store.delete).mockRejectedValueOnce(new Error('mem0 delete failed'))
		app.upsertWorkingMemory({ memoryId: 'mem-1', userId: 'ari', eventAt: 1778511600000 }, 1000)

		const result = await deleteWorkingMemory({ memoryId: 'mem-1', userId: 'ari' }, { app, memoryStore: store, now: 2000 })

		expect(result).toMatchObject({
			backendDeleted: false,
			localDeleted: true,
			warning: expect.stringContaining('deleted local working-memory row only'),
			memory: {
				memoryId: 'mem-1',
				status: 'active',
			},
		})
		expect(app.getWorkingMemory('mem-1')).toBeNull()
		expect(app.listActiveWorkingMemories('ari')).toEqual([])
	})

	it('protects working memories from missing or wrong-user updates', async () => {
		const app = createAppDb(':memory:')
		const { store } = fakeMemoryStore()
		app.upsertWorkingMemory({ memoryId: 'mem-1', userId: 'ari', eventAt: 1778511600000 }, 1000)

		await expect(updateWorkingMemory({
			memoryId: 'missing',
			userId: 'ari',
			eventAt: 1778598000000,
		}, { app, memoryStore: store })).rejects.toThrow('was not found')
		await expect(updateWorkingMemory({
			memoryId: 'mem-1',
			userId: 'bea',
			eventAt: 1778598000000,
		}, { app, memoryStore: store })).rejects.toThrow('does not belong')
		await expect(updateWorkingMemory({
			memoryId: 'mem-1',
			userId: 'ari',
		}, { app, memoryStore: store })).rejects.toThrow('At least one')
	})
})
