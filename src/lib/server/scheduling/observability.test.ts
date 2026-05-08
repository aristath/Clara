import { describe, expect, it } from 'vitest'
import { createAppDb } from '../core/app-db'
import { readSchedulerSnapshot } from './observability'

describe('readSchedulerSnapshot', () => {
	it('combines scheduler tasks, state, queue, and timing hints', () => {
		const handle = createAppDb(':memory:')
		handle.upsertScheduledTask({
			id: 'task:demo:stale',
			taskId: 'demo',
			runAsUserId: 'user-1',
			trigger: { type: 'stale_after', seconds: 3600 },
			policy: { runWhen: 'idle', priority: 4 },
		}, 1000)
		handle.upsertScheduledTask({
			id: 'task:demo:manual',
			taskId: 'demo',
			runAsUserId: 'user-1',
			trigger: { type: 'manual' },
			policy: { runWhen: 'immediate' },
		}, 1001)
		handle.updateScheduledTaskState('task:demo:stale', {
			status: 'queued',
			nextEligibleAt: 5000,
			consecutiveFailures: 1,
			lastError: 'retry later',
		}, 2000)
		handle.enqueueWorkItem({
			id: 'work-1',
			scheduleId: 'task:demo:stale',
			taskId: 'demo',
			runAsUserId: 'user-1',
			priority: 4,
			eligibleAt: 2500,
		}, 1500)

		const snapshot = readSchedulerSnapshot(handle, 3000)

		expect(snapshot.scheduler).toMatchObject({
			started: false,
			pumping: false,
			runningTaskIds: [],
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
			id: 'task:demo:stale',
			taskId: 'demo',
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

	it('counts all queued work even when the displayed queue is capped', () => {
		const handle = createAppDb(':memory:')
		handle.upsertScheduledTask({
			id: 'task:demo:stale',
			taskId: 'demo',
			runAsUserId: 'user-1',
			trigger: { type: 'stale_after', seconds: 3600 },
			policy: { runWhen: 'idle', priority: 4 },
		}, 1000)
		for (let index = 0; index < 125; index++) {
			handle.enqueueWorkItem({
				id: `work-${index}`,
				scheduleId: 'task:demo:stale',
				taskId: 'demo',
				runAsUserId: 'user-1',
			}, 1000 + index)
		}

		const snapshot = readSchedulerSnapshot(handle, 3000)

		expect(snapshot.queue).toHaveLength(100)
		expect(snapshot.summary.queuedWork).toBe(125)
		expect(snapshot.summary.activeWork).toBe(125)
	})

	it('hides retired pipeline schedule rows from the scheduler snapshot', () => {
		const handle = createAppDb(':memory:')
		handle.db.exec(`
			INSERT INTO scheduled_tasks (
				id, task_id, run_as_user_id, trigger_json, policy_json, enabled, created_at, updated_at
			) VALUES (
				'pipeline:demo:cron', 'demo', 'user-1', '{"type":"cron","schedule":"0 9 * * *"}', '{"runWhen":"immediate"}', 1, 1000, 1000
			)
		`)

		const snapshot = readSchedulerSnapshot(handle, 3000)

		expect(snapshot.tasks).toEqual([])
		expect(snapshot.summary.tasks).toBe(0)
	})
})
