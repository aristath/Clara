import { describe, expect, it, vi } from 'vitest'
import { createAppDb } from '../core/app-db'
import type { MemoryStore } from '../memory/store'
import { runHeartbeatTick } from './service'
import type { RunLogger } from '../observability/run-logs'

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

function fakeLogger(): RunLogger {
	return {
		runId: 'heartbeat-run',
		runDir: '/tmp/heartbeat-run',
		log: vi.fn(),
		stepLogPath: vi.fn(() => '/tmp/heartbeat-run/pulse'),
		flush: vi.fn(async () => undefined),
		finish: vi.fn(async () => undefined),
	}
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

	it('runs a heartbeat turn when idle even without active working memories', async () => {
		const runTurn = vi.fn(async () => 'no action')

		const result = await runHeartbeatTick({
			memoryStore: fakeMemoryStore(),
			identity: { soul: '', user: '' },
			now: 1500,
			isAgentBusy: () => false,
			runTurn,
			logger: null,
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
			identity: { soul: '', user: '' },
			now: 1500,
			isAgentBusy: () => false,
			runTurn,
			logger: null,
		})

		expect(result).toEqual({ ran: true, response: 'noticed' })
		expect(runTurn).toHaveBeenCalledWith(expect.objectContaining({
			prompt: expect.stringContaining('John has a project planning meeting today at 15:00 UTC.'),
		}))
	})

	it('includes Clara identity and user context in the heartbeat turn', async () => {
		const runTurn = vi.fn(async () => 'identity-aware')

		await runHeartbeatTick({
			memoryStore: fakeMemoryStore(),
			identity: {
				soul: 'Clara is warm, curious, and proactive.',
				user: 'John prefers clean architecture over bandaids.',
			},
			now: 1500,
			isAgentBusy: () => false,
			runTurn,
			logger: null,
		})

		expect(runTurn).toHaveBeenCalledWith(expect.objectContaining({
			prompt: expect.stringContaining('# SOUL.md'),
		}))
		expect(runTurn).toHaveBeenCalledWith(expect.objectContaining({
			prompt: expect.stringContaining('Clara is warm, curious, and proactive.'),
		}))
		expect(runTurn).toHaveBeenCalledWith(expect.objectContaining({
			prompt: expect.stringContaining('John prefers clean architecture over bandaids.'),
		}))
	})

	it('logs heartbeat prompt and model turn events for auditability', async () => {
		const logger = fakeLogger()
		const runTurn = vi.fn(async ({ logFn }) => {
			logFn?.('llm_response', undefined, 'I will do nothing.')
			return 'I will do nothing.'
		})

		const result = await runHeartbeatTick({
			memoryStore: fakeMemoryStore(),
			identity: { soul: '', user: '' },
			now: 1500,
			isAgentBusy: () => false,
			runTurn,
			logger,
		})

		expect(result).toEqual({ ran: true, response: 'I will do nothing.' })
		expect(logger.log).toHaveBeenCalledWith(expect.objectContaining({
			eventType: 'user_prompt',
			stepId: 'pulse',
			stepLabel: 'Heartbeat',
			content: expect.stringContaining('# Heartbeat'),
		}))
		expect(logger.log).toHaveBeenCalledWith(expect.objectContaining({
			eventType: 'llm_response',
			stepId: 'pulse',
			stepLabel: 'Heartbeat',
			content: 'I will do nothing.',
		}))
		expect(logger.finish).toHaveBeenCalledWith('done')
	})

	it('does not let log finalization mask a heartbeat turn failure', async () => {
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
		const logger = fakeLogger()
		vi.mocked(logger.finish).mockRejectedValue(new Error('log filesystem failed'))

		await expect(runHeartbeatTick({
			memoryStore: fakeMemoryStore(),
			identity: { soul: '', user: '' },
			now: 1500,
			isAgentBusy: () => false,
			runTurn: vi.fn(async () => {
				throw new Error('model turn failed')
			}),
			logger,
		})).rejects.toThrow('model turn failed')

		expect(logger.log).toHaveBeenCalledWith(expect.objectContaining({
			eventType: 'step_error',
			stepId: 'pulse',
			content: 'model turn failed',
		}))
		expect(logger.finish).toHaveBeenCalledWith('error')
		consoleError.mockRestore()
	})
})
