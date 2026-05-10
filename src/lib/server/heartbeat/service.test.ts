import { describe, expect, it, vi } from 'vitest'
import { createAppDb } from '../core/app-db'
import type { MemoryStore } from '../memory/store'
import { runHeartbeatTick } from './service'

function fakeMemoryStore(): MemoryStore {
	return {
		backend: 'fake',
		stats: vi.fn(),
		list: vi.fn(),
		search: vi.fn(),
		searchSimilar: vi.fn(),
		store: vi.fn(),
		get: vi.fn(),
		reinforce: vi.fn(),
		delete: vi.fn(),
		diagnostics: vi.fn(() => ({ backend: 'fake' })),
	} as unknown as MemoryStore
}

describe('heartbeat service', () => {
	it('does not claim or run due actions while the agent is busy', async () => {
		const app = createAppDb(':memory:')
		const notify = vi.fn()
		app.createProactiveAction({
			id: 'action-1',
			userId: 'user-1',
			kind: 'notify',
			dueAt: 1000,
			payload: { message: 'Reminder' },
		}, 500)

		const result = await runHeartbeatTick({
			app,
			memoryStore: fakeMemoryStore(),
			now: 1500,
			isAgentBusy: () => true,
			notify,
		})

		expect(result.action).toBeNull()
		expect(notify).not.toHaveBeenCalled()
		expect(app.getProactiveAction('action-1')).toMatchObject({ status: 'pending', attempts: 0 })
	})

	it('runs one due notify action when idle and marks it done', async () => {
		const app = createAppDb(':memory:')
		const notify = vi.fn(async () => ({ ok: true }))
		app.createProactiveAction({
			id: 'action-1',
			userId: 'user-1',
			memoryId: 'mem-1',
			kind: 'notify',
			dueAt: 1000,
			payload: { message: 'Reminder', silent: true },
		}, 500)

		const result = await runHeartbeatTick({
			app,
			memoryStore: fakeMemoryStore(),
			now: 1500,
			isAgentBusy: () => false,
			notify,
		})

		expect(result.action).toMatchObject({ id: 'action-1', status: 'done' })
		expect(notify).toHaveBeenCalledWith({
			userId: 'user-1',
			message: 'Reminder',
			silent: true,
		})
		expect(app.getProactiveAction('action-1')).toMatchObject({
			status: 'done',
			attempts: 1,
			completedAt: 1500,
		})
	})

	it('releases a failed action for bounded retry', async () => {
		const app = createAppDb(':memory:')
		const notify = vi.fn(async () => ({ ok: false, message: 'Telegram unavailable' }))
		app.createProactiveAction({
			id: 'action-1',
			userId: 'user-1',
			kind: 'notify',
			dueAt: 1000,
			payload: { message: 'Reminder' },
		}, 500)

		const result = await runHeartbeatTick({
			app,
			memoryStore: fakeMemoryStore(),
			now: 1500,
			isAgentBusy: () => false,
			notify,
		})

		expect(result.action).toMatchObject({
			id: 'action-1',
			status: 'pending',
			dueAt: 61_500,
			lastError: 'Telegram unavailable',
		})
	})

	it('marks unsupported action kinds as permanent errors', async () => {
		const app = createAppDb(':memory:')
		app.createProactiveAction({
			id: 'action-1',
			userId: 'user-1',
			kind: 'unknown',
			dueAt: 1000,
		}, 500)

		const result = await runHeartbeatTick({
			app,
			memoryStore: fakeMemoryStore(),
			now: 1500,
			isAgentBusy: () => false,
			notify: vi.fn(),
		})

		expect(result.action).toMatchObject({
			id: 'action-1',
			status: 'error',
			lastError: 'Unsupported proactive action kind: unknown',
		})
	})

	it('expires due working memories even when no action runs', async () => {
		const app = createAppDb(':memory:')
		const memoryStore = fakeMemoryStore()
		app.upsertWorkingMemory({ memoryId: 'mem-1', userId: 'user-1', activeUntil: 1000 }, 500)

		const result = await runHeartbeatTick({
			app,
			memoryStore,
			now: 1500,
			isAgentBusy: () => true,
			notify: vi.fn(),
		})

		expect(result.expiredMemoryIds).toEqual(['mem-1'])
		expect(memoryStore.delete).toHaveBeenCalledWith('mem-1')
		expect(app.getWorkingMemory('mem-1')).toMatchObject({ status: 'expired' })
	})
})
