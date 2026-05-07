import { beforeEach, describe, expect, it, vi } from 'vitest'

const getPipelineMock = vi.hoisted(() => vi.fn())
const startRunLogMock = vi.hoisted(() => vi.fn())
const pumpRunMock = vi.hoisted(() => vi.fn())
const createTaskRunMock = vi.hoisted(() => vi.fn())

vi.mock('./task-pipelines', () => ({ getPipeline: getPipelineMock, listTasks: vi.fn(() => []) }))
vi.mock('./run-log', () => ({ startRunLog: startRunLogMock }))
vi.mock('./run-pump', () => ({ pumpRun: pumpRunMock }))
vi.mock('./app-db', () => ({ getAppHandle: () => ({ createTaskRun: createTaskRunMock }) }))

import { fireHook } from './post-run-hook'

const settings = {
	llmBaseUrl: '',
	llmApiKey: '',
	defaultModel: 'm',
	contextSize: 0,
	mcpServers: [],
	workspace: '/tmp/ws',
}

beforeEach(() => {
	getPipelineMock.mockReset()
	startRunLogMock.mockReset()
	pumpRunMock.mockReset()
	createTaskRunMock.mockReset()
	startRunLogMock.mockReturnValue({
		runId: 'hook-run',
		runDir: '/tmp/run',
		log: vi.fn(),
		stepLogPath: vi.fn(),
		flush: vi.fn(async () => {}),
		finish: vi.fn(async () => {}),
	})
	pumpRunMock.mockResolvedValue('done')
})

describe('fireHook', () => {
	it('runs the hook pipeline through the durable run pump with run_id injected', async () => {
		const hookPipeline = { id: 'h', name: 'H', schedule: null, enabled: true, steps: [] }
		getPipelineMock.mockReturnValue(hookPipeline)

		await fireHook('h', 'parent-run-id', settings)

		expect(getPipelineMock).toHaveBeenCalledWith('h')
		expect(createTaskRunMock).toHaveBeenCalledWith(expect.objectContaining({
			id: 'hook-run',
			taskId: 'h',
			mode: 'sub-task',
			title: 'Post-run hook: H',
			inputs: { run_id: 'parent-run-id' },
		}))
		expect(pumpRunMock).toHaveBeenCalledWith(
			'hook:h:parent-run-id',
			hookPipeline,
			[],
			settings,
			expect.objectContaining({ abort: expect.any(AbortController) }),
			expect.objectContaining({ runId: 'hook-run' }),
			expect.any(Function),
			expect.objectContaining({
				initialOutputs: { run_id: 'parent-run-id' },
				durableTaskRunId: 'hook-run',
			}),
		)
	})

	it('does not throw when the hook pump fails', async () => {
		getPipelineMock.mockReturnValue({ id: 'h', name: 'H', schedule: null, enabled: true, steps: [] })
		pumpRunMock.mockRejectedValue(new Error('boom'))

		await expect(fireHook('h', 'p', settings)).resolves.toBeUndefined()
	})

	it('returns silently when the hook pipeline is missing', async () => {
		getPipelineMock.mockReturnValue(null)

		await fireHook('missing', 'p', settings)

		expect(pumpRunMock).not.toHaveBeenCalled()
		expect(createTaskRunMock).not.toHaveBeenCalled()
		expect(startRunLogMock).not.toHaveBeenCalled()
	})
})
