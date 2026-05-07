import { describe, expect, it } from 'vitest'
import { createAppDb } from './app-db'
import { readSchedulerSnapshot } from './scheduler-observability'

describe('readSchedulerSnapshot', () => {
	it('combines scheduler tasks, state, queue, and timing hints', () => {
		const handle = createAppDb(':memory:')
		handle.upsertScheduledTask({
			id: 'pipeline:demo:stale',
			pipelineId: 'demo',
			runAsUserId: 'user-1',
			trigger: { type: 'stale_after', seconds: 3600 },
			policy: { runWhen: 'idle', priority: 4 },
		}, 1000)
		handle.updateScheduledTaskState('pipeline:demo:stale', {
			status: 'queued',
			nextEligibleAt: 5000,
			consecutiveFailures: 1,
			lastError: 'retry later',
		}, 2000)
		handle.enqueueWorkItem({
			id: 'work-1',
			scheduleId: 'pipeline:demo:stale',
			pipelineId: 'demo',
			runAsUserId: 'user-1',
			priority: 4,
			eligibleAt: 2500,
		}, 1500)

		const snapshot = readSchedulerSnapshot(handle, 3000)

		expect(snapshot.scheduler).toMatchObject({
			started: false,
			pumping: false,
			runningPipelineIds: [],
		})
		expect(snapshot.summary).toMatchObject({
			tasks: 1,
			enabledTasks: 1,
			queuedWork: 1,
			runningWork: 0,
			activeWork: 1,
			disabledTasks: 0,
		})
		expect(snapshot.tasks[0]).toMatchObject({
			id: 'pipeline:demo:stale',
			pipelineId: 'demo',
			nextEligibleInMs: 2000,
			state: {
				status: 'queued',
				consecutiveFailures: 1,
				lastError: 'retry later',
			},
		})
		expect(snapshot.queue[0]).toMatchObject({
			id: 'work-1',
			status: 'queued',
			ageMs: 1500,
			eligibleInMs: -500,
		})
	})
})
