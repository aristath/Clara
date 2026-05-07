import { describe, expect, it, vi, beforeEach } from 'vitest'

const readSchedulerSnapshotMock = vi.hoisted(() => vi.fn())
const ensureSchedulerStartedMock = vi.hoisted(() => vi.fn())
const wakeSchedulerMock = vi.hoisted(() => vi.fn())
const enqueuePipelineRunMock = vi.hoisted(() => vi.fn())

vi.mock('$lib/server/scheduler-observability', () => ({
	readSchedulerSnapshot: readSchedulerSnapshotMock,
}))

vi.mock('$lib/server/scheduler', () => ({
	ensureSchedulerStarted: ensureSchedulerStartedMock,
	wakeScheduler: wakeSchedulerMock,
}))

vi.mock('$lib/server/pipeline-queue', () => ({
	enqueuePipelineRun: enqueuePipelineRunMock,
}))

const { GET, POST } = await import('./+server')

beforeEach(() => {
	readSchedulerSnapshotMock.mockReset()
	ensureSchedulerStartedMock.mockReset()
	wakeSchedulerMock.mockReset()
	enqueuePipelineRunMock.mockReset()

	readSchedulerSnapshotMock.mockReturnValue({ ok: true })
	ensureSchedulerStartedMock.mockResolvedValue(undefined)
	enqueuePipelineRunMock.mockImplementation(async (input) => ({
		id: `item-${enqueuePipelineRunMock.mock.calls.length}`,
		scheduleId: `pipeline:${input.pipeline}:queue`,
		pipelineId: input.pipeline,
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

	it('enqueues one pipeline and wakes the scheduler', async () => {
		const res = await postJson({
			pipeline: 'worker',
			inputs: { symbol: 'EXAMPLE.US', rank: 7 },
			title: 'Generate queries for EXAMPLE.US',
			dedupe_key: 'worker:EXAMPLE.US',
			priority: '3.8',
		})

		expect(res.status).toBe(201)
		expect(enqueuePipelineRunMock).toHaveBeenCalledWith({
			pipeline: 'worker',
			inputs: { symbol: 'EXAMPLE.US', rank: '7' },
			title: 'Generate queries for EXAMPLE.US',
			dedupeKey: 'worker:EXAMPLE.US',
			priority: 3,
			eligibleAt: undefined,
		})
		expect(wakeSchedulerMock).toHaveBeenCalledTimes(1)
		expect(await res.json()).toMatchObject({
			ok: true,
			item: {
				pipelineId: 'worker',
				inputs: { symbol: 'EXAMPLE.US', rank: '7' },
				dedupeKey: 'worker:EXAMPLE.US',
			},
		})
	})

	it('enqueues a batch of pipeline items', async () => {
		const res = await postJson({
			items: [
				{ pipeline: 'worker', inputs: { symbol: 'EXAMPLE.US' } },
				{ pipeline: 'worker', inputs: { symbol: 'SAMPLE.EU' }, dedupeKey: 'worker:SAMPLE.EU' },
			],
		})

		expect(res.status).toBe(201)
		expect(enqueuePipelineRunMock).toHaveBeenCalledTimes(2)
		expect(wakeSchedulerMock).toHaveBeenCalledTimes(1)
		expect(await res.json()).toMatchObject({
			ok: true,
			items: [
				{ pipelineId: 'worker', inputs: { symbol: 'EXAMPLE.US' } },
				{ pipelineId: 'worker', dedupeKey: 'worker:SAMPLE.EU' },
			],
		})
	})
})
