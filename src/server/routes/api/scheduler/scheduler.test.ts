import { describe, expect, it, vi, beforeEach } from "vitest"
import type { EnqueueTaskInput } from "$lib/server/scheduling/queue"

const readSchedulerSnapshotMock = vi.hoisted(() => vi.fn())
const ensureSchedulerStartedMock = vi.hoisted(() => vi.fn())
const wakeSchedulerMock = vi.hoisted(() => vi.fn())
const enqueueTaskRunMock = vi.hoisted(() => vi.fn())

vi.mock("$lib/server/scheduling/observability", () => ({
	readSchedulerSnapshot: readSchedulerSnapshotMock,
}))

vi.mock("$lib/server/scheduling/scheduler", () => ({
	ensureSchedulerStarted: ensureSchedulerStartedMock,
	wakeScheduler: wakeSchedulerMock,
}))

vi.mock("$lib/server/scheduling/queue", () => ({
	enqueueTaskRun: enqueueTaskRunMock,
}))

const { GET, POST } = await import("./route")

beforeEach(() => {
	readSchedulerSnapshotMock.mockReset()
	ensureSchedulerStartedMock.mockReset()
	wakeSchedulerMock.mockReset()
	enqueueTaskRunMock.mockReset()

	readSchedulerSnapshotMock.mockReturnValue({ ok: true })
	ensureSchedulerStartedMock.mockResolvedValue(undefined)
	enqueueTaskRunMock.mockImplementation((input: EnqueueTaskInput) =>
		Promise.resolve({
			id: `item-${enqueueTaskRunMock.mock.calls.length}`,
			scheduleId: `task:${input.task}:queue`,
			taskId: input.task,
			runAsUserId: "user-1",
			title: input.title ?? null,
			inputs: input.inputs ?? {},
			dedupeKey: input.dedupeKey ?? null,
			priority: input.priority ?? 0,
			status: "queued",
			eligibleAt: input.eligibleAt ?? 1000,
			claimedAt: null,
			startedAt: null,
			finishedAt: null,
			error: null,
			createdAt: 1000,
			updatedAt: 1000,
		}),
	)
})

function postJson(body: unknown) {
	return POST({
		request: new Request("http://test/api/scheduler", {
			method: "POST",
			body: JSON.stringify(body),
			headers: { "content-type": "application/json" },
		}),
	} as unknown as Parameters<typeof POST>[0])
}

describe("/api/scheduler", () => {
	it("returns the scheduler snapshot", async () => {
		const res = GET()
		expect(await res.json()).toEqual({ ok: true })
	})

	it("enqueues one task and wakes the scheduler", async () => {
		const res = await postJson({
			task: "worker",
			inputs: { symbol: "EXAMPLE.US", rank: 7 },
			title: "Generate queries for EXAMPLE.US",
			dedupe_key: "worker:EXAMPLE.US",
			priority: "3.8",
		})

		expect(res.status).toBe(201)
		expect(enqueueTaskRunMock).toHaveBeenCalledWith({
			task: "worker",
			inputs: { symbol: "EXAMPLE.US", rank: "7" },
			title: "Generate queries for EXAMPLE.US",
			dedupeKey: "worker:EXAMPLE.US",
			priority: 3,
			eligibleAt: undefined,
		})
		expect(wakeSchedulerMock).toHaveBeenCalledTimes(1)
		expect(await res.json()).toMatchObject({
			ok: true,
			item: {
				taskId: "worker",
				inputs: { symbol: "EXAMPLE.US", rank: "7" },
				dedupeKey: "worker:EXAMPLE.US",
			},
		})
	})

	it("enqueues a batch of task items", async () => {
		const res = await postJson({
			items: [
				{ task: "worker", inputs: { symbol: "EXAMPLE.US" } },
				{ task: "worker", inputs: { symbol: "SAMPLE.EU" }, dedupeKey: "worker:SAMPLE.EU" },
			],
		})

		expect(res.status).toBe(201)
		expect(enqueueTaskRunMock).toHaveBeenCalledTimes(2)
		expect(wakeSchedulerMock).toHaveBeenCalledTimes(1)
		expect(await res.json()).toMatchObject({
			ok: true,
			items: [
				{ taskId: "worker", inputs: { symbol: "EXAMPLE.US" } },
				{ taskId: "worker", dedupeKey: "worker:SAMPLE.EU" },
			],
		})
	})

	it("normalizes eligibleAt from epoch seconds to epoch milliseconds", async () => {
		const res = await postJson({
			task: "worker",
			eligibleAt: 1714464000,
		})

		expect(res.status).toBe(201)
		expect(enqueueTaskRunMock).toHaveBeenCalledWith({
			task: "worker",
			inputs: undefined,
			title: undefined,
			dedupeKey: undefined,
			priority: undefined,
			eligibleAt: 1714464000000,
		})
		expect(await res.json()).toMatchObject({
			ok: true,
			item: {
				eligibleAt: 1714464000000,
			},
		})
	})

	it("rejects object-valued task inputs instead of stringifying them", async () => {
		await expect(
			postJson({
				task: "worker",
				inputs: { payload: { nested: true } },
			}),
		).rejects.toMatchObject({ status: 400 })

		expect(ensureSchedulerStartedMock).not.toHaveBeenCalled()
		expect(enqueueTaskRunMock).not.toHaveBeenCalled()
	})
})
