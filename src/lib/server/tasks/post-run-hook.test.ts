import { beforeEach, describe, expect, it, vi } from 'vitest'

const getTaskMock = vi.hoisted(() => vi.fn())
const startRunLogMock = vi.hoisted(() => vi.fn())
const pumpRunMock = vi.hoisted(() => vi.fn())
const createTaskRunMock = vi.hoisted(() => vi.fn())

vi.mock('./definitions', () => ({ getTask: getTaskMock }))
vi.mock('./logs', () => ({ startRunLog: startRunLogMock }))
vi.mock('./runner', () => ({ pumpRun: pumpRunMock }))
vi.mock('../core/app-db', () => ({ getAppHandle: () => ({ createTaskRun: createTaskRunMock }) }))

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
	getTaskMock.mockReset()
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
	it('runs the hook task through the durable run pump with run_id injected', async () => {
		const hookTask = { id: 'h', name: 'H', schedule: null, enabled: true, steps: [] }
		getTaskMock.mockReturnValue(hookTask)

		await fireHook('h', 'parent-run-id', settings)

		expect(getTaskMock).toHaveBeenCalledWith('h')
		expect(createTaskRunMock).toHaveBeenCalledWith(expect.objectContaining({
			id: 'hook-run',
			taskId: 'h',
			taskHash: expect.stringMatching(/^sha256:/),
			mode: 'sub-task',
			title: 'Post-run hook: H',
			inputs: { run_id: 'parent-run-id' },
		}))
		expect(pumpRunMock).toHaveBeenCalledWith(
			'hook:h:parent-run-id',
			hookTask,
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
		getTaskMock.mockReturnValue({ id: 'h', name: 'H', schedule: null, enabled: true, steps: [] })
		pumpRunMock.mockRejectedValue(new Error('boom'))

		await expect(fireHook('h', 'p', settings)).resolves.toBeUndefined()
	})

	it('returns silently when the hook task is missing', async () => {
		getTaskMock.mockReturnValue(null)

		await fireHook('missing', 'p', settings)

		expect(pumpRunMock).not.toHaveBeenCalled()
		expect(createTaskRunMock).not.toHaveBeenCalled()
		expect(startRunLogMock).not.toHaveBeenCalled()
	})
})
