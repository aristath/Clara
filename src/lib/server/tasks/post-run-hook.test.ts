import { beforeEach, describe, expect, it, vi } from 'vitest'

const getTaskMock = vi.hoisted(() => vi.fn())
const enqueueTaskRunMock = vi.hoisted(() => vi.fn())

vi.mock('./definitions', () => ({ getTask: getTaskMock }))
vi.mock('../scheduling/queue', () => ({ enqueueTaskRun: enqueueTaskRunMock }))

import { fireHook } from './post-run-hook'

beforeEach(() => {
	getTaskMock.mockReset()
	enqueueTaskRunMock.mockReset()
	enqueueTaskRunMock.mockResolvedValue({ id: 'queued-hook', status: 'queued' })
})

describe('fireHook', () => {
	it('queues the hook task with run_id injected', async () => {
		getTaskMock.mockReturnValue({ id: 'h', name: 'H', schedule: null, enabled: true, steps: [] })

		await fireHook('h', 'parent-run-id')

		expect(getTaskMock).toHaveBeenCalledWith('h')
		expect(enqueueTaskRunMock).toHaveBeenCalledWith({
			task: 'h',
			title: 'Post-run hook: H',
			inputs: { run_id: 'parent-run-id' },
			dedupeKey: 'post-run-hook:h:parent-run-id',
		})
	})

	it('does not throw when hook enqueue fails', async () => {
		getTaskMock.mockReturnValue({ id: 'h', name: 'H', schedule: null, enabled: true, steps: [] })
		enqueueTaskRunMock.mockRejectedValue(new Error('boom'))

		await expect(fireHook('h', 'p')).resolves.toBeUndefined()
	})

	it('returns silently when the hook task is missing', async () => {
		getTaskMock.mockReturnValue(null)

		await fireHook('missing', 'p')

		expect(enqueueTaskRunMock).not.toHaveBeenCalled()
	})
})
