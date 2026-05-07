import { describe, expect, it } from 'vitest'
import {
	acquireTaskRun,
	getActiveTaskRun,
	listActiveTaskRuns,
	TaskAlreadyRunningError,
} from './task-run-guard'

describe('task-run-guard', () => {
	it('prevents a second active run for the same task', () => {
		const release = acquireTaskRun('daily-research', {
			source: 'manual',
			runId: 'run-1',
			title: 'Daily Research',
			startedAt: 1000,
		})

		expect(getActiveTaskRun('daily-research')).toMatchObject({
			taskId: 'daily-research',
			source: 'manual',
			runId: 'run-1',
			startedAt: 1000,
		})
		expect(() => acquireTaskRun('daily-research', {
			source: 'scheduled',
			runId: 'run-2',
		})).toThrow(TaskAlreadyRunningError)

		release()
		expect(getActiveTaskRun('daily-research')).toBeNull()
	})

	it('allows different tasks to run at the same time', () => {
		const releaseA = acquireTaskRun('task-a', { source: 'manual', runId: 'a', startedAt: 2000 })
		const releaseB = acquireTaskRun('task-b', { source: 'scheduled', runId: 'b', startedAt: 1000 })

		expect(listActiveTaskRuns().map((run) => run.taskId)).toEqual(['task-b', 'task-a'])

		releaseA()
		releaseB()
	})
})
