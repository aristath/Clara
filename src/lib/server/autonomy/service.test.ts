import { describe, expect, it, vi } from 'vitest'
import { createAppDb } from '../core/app-db'
import type { MemoryStore } from '../memory/store'
import { interruptAutonomy, runAutonomyTick } from './service'
import type { RunLogger } from '../observability/run-logs'
import type { Settings } from '$lib/types/settings'
import { llmString } from '../llm/strings'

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
		runId: 'autonomy-run',
		runDir: '/tmp/autonomy-run',
		log: vi.fn(),
		stepLogPath: vi.fn(() => '/tmp/autonomy-run/turn'),
		flush: vi.fn(async () => undefined),
		finish: vi.fn(async () => undefined),
	}
}

function fakeSettings(overrides: Partial<Settings> = {}): Settings {
	return {
		llmBaseUrl: 'http://localhost:8080/v1',
		llmApiKey: 'local',
		defaultModel: 'model',
		mcpServers: [],
		contextSize: 0,
		workspace: '/tmp',
		...overrides,
	}
}

describe('autonomy service', () => {
	it('reports no interruption when no autonomy turn is active', () => {
		expect(interruptAutonomy('chat started')).toBe(false)
	})

	it('does not run an autonomy turn while the agent is busy', async () => {
		const runTurn = vi.fn()

		const result = await runAutonomyTick({
			settings: fakeSettings(),
			now: 1500,
			isAgentBusy: () => true,
			runTurn,
		})

		expect(result).toEqual({ ran: false, response: null })
		expect(runTurn).not.toHaveBeenCalled()
	})

	it('runs an autonomy turn when idle even without active working memories', async () => {
		const runTurn = vi.fn(async () => 'no action')

		const result = await runAutonomyTick({
			settings: fakeSettings(),
			memoryStore: fakeMemoryStore(),
			identity: { soul: '', user: '' },
			now: 1500,
			isAgentBusy: () => false,
			runTurn,
			logger: null,
		})

		expect(result).toEqual({ ran: true, response: 'no action' })
		expect(runTurn).toHaveBeenCalledWith(expect.objectContaining({
			kind: 'generic',
			userId: 'user-1',
			now: 1500,
			prompt: expect.any(String),
		}))
	})

	it('skips user autonomy when nothing user-relevant needs attention', async () => {
		const app = createAppDb(':memory:')
		const runTurn = vi.fn()

		const result = await runAutonomyTick({
			kind: 'user',
			settings: fakeSettings(),
			app,
			memoryStore: fakeMemoryStore(),
			identity: { soul: '', user: '' },
			now: 1500,
			isAgentBusy: () => false,
			runTurn,
			logger: null,
		})

		expect(result).toEqual({ ran: false, response: null })
		expect(runTurn).not.toHaveBeenCalled()
	})

	it('runs user autonomy when active working memories need attention', async () => {
		const app = createAppDb(':memory:')
		const runTurn = vi.fn(async () => 'notified')
		const now = new Date(2030, 0, 14, 12, 0, 0).getTime()
		app.upsertWorkingMemory({ memoryId: 'mem-1', userId: 'user-1', eventAt: now }, 500)

		const result = await runAutonomyTick({
			kind: 'user',
			settings: fakeSettings(),
			app,
			memoryStore: fakeMemoryStore({ 'mem-1': 'John has a project planning meeting today at 15:00 UTC.' }),
			identity: { soul: '', user: '' },
			now,
			isAgentBusy: () => false,
			runTurn,
			logger: null,
		})

		expect(result).toEqual({ ran: true, response: 'notified' })
		expect(runTurn).toHaveBeenCalledWith(expect.objectContaining({
			kind: 'user',
			prompt: expect.stringContaining('John has a project planning meeting today at 15:00 UTC.'),
		}))
	})

	it('skips default autonomy when no model is configured', async () => {
		const logger = fakeLogger()

		const result = await runAutonomyTick({
			settings: fakeSettings({ defaultModel: '' }),
			memoryStore: fakeMemoryStore(),
			identity: { soul: '', user: '' },
			now: 1500,
			isAgentBusy: () => false,
			logger,
		})

		expect(result).toEqual({ ran: false, response: null })
		expect(logger.log).not.toHaveBeenCalled()
		expect(logger.finish).not.toHaveBeenCalled()
	})

	it('includes active working memories as autonomy context without deterministic notification state', async () => {
		const app = createAppDb(':memory:')
		const runTurn = vi.fn(async () => 'noticed')
		const now = new Date(2030, 0, 14, 12, 0, 0).getTime()
		app.upsertWorkingMemory({ memoryId: 'mem-1', userId: 'user-1', eventAt: now }, 500)

		const result = await runAutonomyTick({
			settings: fakeSettings(),
			app,
			memoryStore: fakeMemoryStore({ 'mem-1': 'John has a project planning meeting today at 15:00 UTC.' }),
			identity: { soul: '', user: '' },
			now,
			isAgentBusy: () => false,
			runTurn,
			logger: null,
		})

		expect(result).toEqual({ ran: true, response: 'noticed' })
		expect(runTurn).toHaveBeenCalledWith(expect.objectContaining({
			prompt: expect.stringContaining('John has a project planning meeting today at 15:00 UTC.'),
		}))
	})

	it('keeps autonomy running when semantic memory lookup is unavailable', async () => {
		const app = createAppDb(':memory:')
		const logger = fakeLogger()
		const memoryStore = fakeMemoryStore()
		const runTurn = vi.fn(async () => 'continued')
		const now = new Date(2030, 0, 14, 12, 0, 0).getTime()
		app.upsertWorkingMemory({ memoryId: 'mem-1', userId: 'user-1', eventAt: now }, 500)
		vi.mocked(memoryStore.get).mockRejectedValue(new Error('mem0 offline'))

		const result = await runAutonomyTick({
			settings: fakeSettings(),
			app,
			memoryStore,
			identity: { soul: '', user: '' },
			now,
			isAgentBusy: () => false,
			runTurn,
			logger,
		})

		expect(result).toEqual({ ran: true, response: 'continued' })
		expect(runTurn).toHaveBeenCalledWith(expect.objectContaining({
			prompt: expect.stringContaining(llmString('autonomy.no_time_relevant_memories')),
		}))
		expect(logger.finish).toHaveBeenCalledWith('done')
	})

	it('includes Clara identity and user context in the autonomy turn', async () => {
		const runTurn = vi.fn(async () => 'identity-aware')

		await runAutonomyTick({
			settings: fakeSettings(),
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
			prompt: expect.stringContaining(llmString('identity.soul_header', { path: '' }).split('\n')[0]),
		}))
		expect(runTurn).toHaveBeenCalledWith(expect.objectContaining({
			prompt: expect.stringContaining('Clara is warm, curious, and proactive.'),
		}))
		expect(runTurn).toHaveBeenCalledWith(expect.objectContaining({
			prompt: expect.stringContaining('John prefers clean architecture over bandaids.'),
		}))
	})

	it('logs autonomy prompt and model turn events for auditability', async () => {
		const logger = fakeLogger()
		const runTurn = vi.fn(async ({ logFn }) => {
			logFn?.('llm_response', undefined, 'I will do nothing.')
			return 'I will do nothing.'
		})

		const result = await runAutonomyTick({
			settings: fakeSettings(),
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
			stepId: 'turn',
			stepLabel: 'Autonomy',
			content: expect.any(String),
		}))
		expect(logger.log).toHaveBeenCalledWith(expect.objectContaining({
			eventType: 'llm_response',
			stepId: 'turn',
			stepLabel: 'Autonomy',
			content: 'I will do nothing.',
		}))
		expect(logger.finish).toHaveBeenCalledWith('done')
	})

	it('lets foreground chat interrupt an active autonomy turn', async () => {
		const logger = fakeLogger()
		const signal = { current: null as AbortSignal | null }
		let markStarted: (() => void) | null = null
		const started = new Promise<void>((resolve) => {
			markStarted = resolve
		})
		const runTurn = vi.fn(({ signal: inputSignal }) => {
			signal.current = inputSignal
			markStarted?.()
			return new Promise<string>((_, reject) => {
				inputSignal.addEventListener('abort', () => {
					const err = new Error('aborted')
					err.name = 'AbortError'
					reject(err)
				}, { once: true })
			})
		})

		const tick = runAutonomyTick({
			settings: fakeSettings(),
			memoryStore: fakeMemoryStore(),
			identity: { soul: '', user: '' },
			now: 1500,
			isAgentBusy: () => false,
			runTurn,
			logger,
		})
		await started

		expect(interruptAutonomy('User chat started')).toBe(true)
		await expect(tick).resolves.toEqual({ ran: true, response: null })
		expect(signal.current?.aborted).toBe(true)
		expect(logger.log).toHaveBeenCalledWith(expect.objectContaining({
			eventType: 'step_cancelled',
			stepId: 'turn',
			content: 'User chat started',
		}))
		expect(logger.finish).toHaveBeenCalledWith('cancelled')
	})

	it('treats an aborted autonomy turn as cancelled even if the turn resolves', async () => {
		const logger = fakeLogger()
		let markStarted: (() => void) | null = null
		const started = new Promise<void>((resolve) => {
			markStarted = resolve
		})
		const runTurn = vi.fn(({ signal }) => {
			markStarted?.()
			return new Promise<string>((resolve) => {
				signal.addEventListener('abort', () => resolve('late response'), { once: true })
			})
		})

		const tick = runAutonomyTick({
			settings: fakeSettings(),
			memoryStore: fakeMemoryStore(),
			identity: { soul: '', user: '' },
			now: 1500,
			isAgentBusy: () => false,
			runTurn,
			logger,
		})
		await started

		expect(interruptAutonomy('User chat started')).toBe(true)
		await expect(tick).resolves.toEqual({ ran: true, response: null })
		expect(logger.log).toHaveBeenCalledWith(expect.objectContaining({
			eventType: 'step_cancelled',
			stepId: 'turn',
			content: 'User chat started',
		}))
		expect(logger.finish).toHaveBeenCalledWith('cancelled')
	})

	it('does not let log finalization mask an autonomy turn failure', async () => {
		const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
		const logger = fakeLogger()
		vi.mocked(logger.finish).mockRejectedValue(new Error('log filesystem failed'))

		await expect(runAutonomyTick({
			settings: fakeSettings(),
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
			stepId: 'turn',
			content: 'model turn failed',
		}))
		expect(logger.finish).toHaveBeenCalledWith('error')
		consoleError.mockRestore()
	})
})
