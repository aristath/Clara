import { describe, expect, it, vi } from 'vitest'
import { createAppDb } from '../core/app-db'
import type { MemoryStore } from '../memory/store'
import { runHeartbeatTick } from './service'

function fakeMemoryStore(records: Record<string, string> = {}): MemoryStore {
	return {
		backend: 'fake',
		stats: vi.fn(),
		list: vi.fn(),
		search: vi.fn(),
		searchSimilar: vi.fn(),
		store: vi.fn(),
		get: vi.fn(async (id: string) => records[id] ? { id, content: records[id] } : null),
		reinforce: vi.fn(),
		delete: vi.fn(),
		diagnostics: vi.fn(() => ({ backend: 'fake' })),
	} as unknown as MemoryStore
}

describe('heartbeat service', () => {
	it('does not notify due working memories while the agent is busy', async () => {
		const app = createAppDb(':memory:')
		const notify = vi.fn()
		app.upsertWorkingMemory({ memoryId: 'mem-1', userId: 'user-1', eventAt: 1000 }, 500)

		const result = await runHeartbeatTick({
			app,
			memoryStore: fakeMemoryStore({ 'mem-1': 'Reminder' }),
			now: 1500,
			isAgentBusy: () => true,
			notify,
		})

		expect(result.notifiedMemory).toBeNull()
		expect(notify).not.toHaveBeenCalled()
		expect(app.getWorkingMemory('mem-1')).toMatchObject({ notifiedAt: null })
	})

	it('notifies one due working memory when idle and marks it notified', async () => {
		const app = createAppDb(':memory:')
		const notify = vi.fn(async () => ({ ok: true }))
		app.upsertWorkingMemory({ memoryId: 'future', userId: 'user-1', eventAt: 5000 }, 500)
		app.upsertWorkingMemory({ memoryId: 'due', userId: 'user-1', eventAt: 1000 }, 500)

		const result = await runHeartbeatTick({
			app,
			memoryStore: fakeMemoryStore({ due: 'Take out the trash tonight.' }),
			now: 1500,
			isAgentBusy: () => false,
			notify,
		})

		expect(result.notifiedMemory).toMatchObject({ memoryId: 'due', notifiedAt: 1500 })
		expect(notify).toHaveBeenCalledWith({
			userId: 'user-1',
			message: 'Take out the trash tonight.',
			silent: false,
		})
		expect(app.getWorkingMemory('future')).toMatchObject({ notifiedAt: null })
	})

	it('leaves due working memories unnotified when notification delivery fails', async () => {
		const app = createAppDb(':memory:')
		const notify = vi.fn(async () => ({ ok: false, message: 'Telegram unavailable' }))
		app.upsertWorkingMemory({ memoryId: 'mem-1', userId: 'user-1', eventAt: 1000 }, 500)

		await expect(runHeartbeatTick({
			app,
			memoryStore: fakeMemoryStore({ 'mem-1': 'Reminder' }),
			now: 1500,
			isAgentBusy: () => false,
			notify,
		})).rejects.toThrow('Telegram unavailable')

		expect(app.getWorkingMemory('mem-1')).toMatchObject({ notifiedAt: null })
	})

	it('marks due working memories notified when their semantic memory is unavailable', async () => {
		const app = createAppDb(':memory:')
		const notify = vi.fn()
		app.upsertWorkingMemory({ memoryId: 'mem-1', userId: 'user-1', eventAt: 1000 }, 500)

		const result = await runHeartbeatTick({
			app,
			memoryStore: fakeMemoryStore(),
			now: 1500,
			isAgentBusy: () => false,
			notify,
		})

		expect(result.notifiedMemory).toMatchObject({ memoryId: 'mem-1', notifiedAt: 1500 })
		expect(notify).not.toHaveBeenCalled()
	})
})
