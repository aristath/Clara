import { describe, expect, it, vi } from 'vitest'
import { createAppDb } from './app-db'
import { enqueueWorkflowRun, workflowQueueTaskId } from './workflow-queue'

vi.mock('./workflows', () => ({
	getWorkflowByName: vi.fn(async (id: string) => id === 'worker'
		? { id: 'worker', name: 'Worker', enabled: false, schedule: null, steps: [] }
		: null),
}))

describe('enqueueWorkflowRun', () => {
	it('creates a queue task and enqueues workflow work with inputs', async () => {
		const handle = createAppDb(':memory:')
		const item = await enqueueWorkflowRun({
			workflow: 'worker',
			runAsUserId: 'user-1',
			title: 'Generate queries for EXAMPLE.US',
			inputs: { symbol: 'EXAMPLE.US' },
			dedupeKey: 'worker:EXAMPLE.US',
			priority: 7,
		}, 1000, handle)

		expect(item).toMatchObject({
			workflowId: 'worker',
			taskId: workflowQueueTaskId('worker'),
			runAsUserId: 'user-1',
			title: 'Generate queries for EXAMPLE.US',
			inputs: { symbol: 'EXAMPLE.US' },
			dedupeKey: 'worker:EXAMPLE.US',
			priority: 7,
			status: 'queued',
		})
		expect(handle.getScheduledTask(workflowQueueTaskId('worker'))).toMatchObject({
			id: workflowQueueTaskId('worker'),
			workflowId: 'worker',
			trigger: { type: 'queued_workflow' },
			policy: { runWhen: 'idle', priority: 7, source: 'enqueue_workflow' },
			enabled: true,
		})
		expect(handle.getScheduledTaskState(workflowQueueTaskId('worker'))).toMatchObject({
			status: 'queued',
		})
	})
})
