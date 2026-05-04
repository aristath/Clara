import { describe, expect, it, vi, beforeEach } from 'vitest'

const readSchedulerSnapshotMock = vi.hoisted(() => vi.fn())
const ensureWorkflowSchedulerStartedMock = vi.hoisted(() => vi.fn())
const wakeWorkflowSchedulerMock = vi.hoisted(() => vi.fn())
const enqueueWorkflowRunMock = vi.hoisted(() => vi.fn())

vi.mock('$lib/server/scheduler-observability', () => ({
	readSchedulerSnapshot: readSchedulerSnapshotMock,
}))

vi.mock('$lib/server/scheduler', () => ({
	ensureWorkflowSchedulerStarted: ensureWorkflowSchedulerStartedMock,
	wakeWorkflowScheduler: wakeWorkflowSchedulerMock,
}))

vi.mock('$lib/server/workflow-queue', () => ({
	enqueueWorkflowRun: enqueueWorkflowRunMock,
}))

const { GET, POST } = await import('./+server')

beforeEach(() => {
	readSchedulerSnapshotMock.mockReset()
	ensureWorkflowSchedulerStartedMock.mockReset()
	wakeWorkflowSchedulerMock.mockReset()
	enqueueWorkflowRunMock.mockReset()

	readSchedulerSnapshotMock.mockReturnValue({ ok: true })
	ensureWorkflowSchedulerStartedMock.mockResolvedValue(undefined)
	enqueueWorkflowRunMock.mockImplementation(async (input) => ({
		id: `item-${enqueueWorkflowRunMock.mock.calls.length}`,
		taskId: `workflow:${input.workflow}:queue`,
		workflowId: input.workflow,
		runAsUserId: 'user-1',
		title: input.title ?? null,
		inputs: input.inputs ?? {},
		dedupeKey: input.dedupeKey ?? null,
		priority: input.priority ?? 0,
		status: 'queued',
		eligibleAt: input.eligibleAt ?? 1000,
		claimedAt: null,
		startedAt: null,
		finishedAt: null,
		error: null,
		createdAt: 1000,
		updatedAt: 1000,
	}))
})

function postJson(body: unknown) {
	return POST({
		request: new Request('http://test/api/scheduler', {
			method: 'POST',
			body: JSON.stringify(body),
			headers: { 'content-type': 'application/json' },
		}),
	} as Parameters<typeof POST>[0])
}

describe('/api/scheduler', () => {
	it('returns the scheduler snapshot', async () => {
		const res = GET()
		expect(await res.json()).toEqual({ ok: true })
	})

	it('enqueues one workflow and wakes the scheduler', async () => {
		const res = await postJson({
			workflow: 'worker',
			inputs: { symbol: 'EXAMPLE.US', rank: 7 },
			title: 'Generate queries for EXAMPLE.US',
			dedupe_key: 'worker:EXAMPLE.US',
			priority: '3.8',
		})

		expect(res.status).toBe(201)
		expect(enqueueWorkflowRunMock).toHaveBeenCalledWith({
			workflow: 'worker',
			inputs: { symbol: 'EXAMPLE.US', rank: '7' },
			title: 'Generate queries for EXAMPLE.US',
			dedupeKey: 'worker:EXAMPLE.US',
			priority: 3,
			eligibleAt: undefined,
		})
		expect(wakeWorkflowSchedulerMock).toHaveBeenCalledTimes(1)
		expect(await res.json()).toMatchObject({
			ok: true,
			item: {
				workflowId: 'worker',
				inputs: { symbol: 'EXAMPLE.US', rank: '7' },
				dedupeKey: 'worker:EXAMPLE.US',
			},
		})
	})

	it('enqueues a batch of workflow items', async () => {
		const res = await postJson({
			items: [
				{ workflow: 'worker', inputs: { symbol: 'EXAMPLE.US' } },
				{ workflow: 'worker', inputs: { symbol: 'SAMPLE.EU' }, dedupeKey: 'worker:SAMPLE.EU' },
			],
		})

		expect(res.status).toBe(201)
		expect(enqueueWorkflowRunMock).toHaveBeenCalledTimes(2)
		expect(wakeWorkflowSchedulerMock).toHaveBeenCalledTimes(1)
		expect(await res.json()).toMatchObject({
			ok: true,
			items: [
				{ workflowId: 'worker', inputs: { symbol: 'EXAMPLE.US' } },
				{ workflowId: 'worker', dedupeKey: 'worker:SAMPLE.EU' },
			],
		})
	})
})
