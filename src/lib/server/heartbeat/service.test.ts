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
	it('does not run a heartbeat turn while the agent is busy', async () => {
		const runTurn = vi.fn()

		const result = await runHeartbeatTick({
			now: 1500,
			isAgentBusy: () => true,
			runTurn,
		})

		expect(result).toEqual({ ran: false, response: null })
		expect(runTurn).not.toHaveBeenCalled()
	})

	it('runs a heartbeat turn when idle even without due working memories', async () => {
		const runTurn = vi.fn(async () => 'no action')

		const result = await runHeartbeatTick({
			memoryStore: fakeMemoryStore(),
			now: 1500,
			isAgentBusy: () => false,
			runTurn,
		})

		expect(result).toEqual({ ran: true, response: 'no action' })
		expect(runTurn).toHaveBeenCalledWith(expect.objectContaining({
			userId: 'user-1',
			now: 1500,
			prompt: expect.stringContaining("periodic idle heartbeat"),
		}))
	})

	it('includes active working memories as heartbeat context without deterministic notification state', async () => {
		const app = createAppDb(':memory:')
		const runTurn = vi.fn(async () => 'noticed')
		app.upsertWorkingMemory({ memoryId: 'mem-1', userId: 'user-1', eventAt: 1500 }, 500)

		const result = await runHeartbeatTick({
			app,
			memoryStore: fakeMemoryStore({ 'mem-1': 'John has a project planning meeting today at 15:00 UTC.' }),
			now: 1500,
			isAgentBusy: () => false,
			runTurn,
		})

		expect(result).toEqual({ ran: true, response: 'noticed' })
		expect(runTurn).toHaveBeenCalledWith(expect.objectContaining({
			prompt: expect.stringContaining('John has a project planning meeting today at 15:00 UTC.'),
		}))
	})
})
