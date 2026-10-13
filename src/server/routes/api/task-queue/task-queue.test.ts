import { describe, expect, it, vi, beforeEach } from "vitest"
import type { EnqueueTaskInput } from "$lib/server/tasks/queue"

const ensureTaskQueueStartedMock = vi.hoisted(() => vi.fn())
const wakeTaskQueueMock = vi.hoisted(() => vi.fn())
const enqueueTaskRunMock = vi.hoisted(() => vi.fn())

vi.mock("$lib/server/tasks/queue-worker", () => ({
	ensureTaskQueueStarted: ensureTaskQueueStartedMock,
	wakeTaskQueue: wakeTaskQueueMock,
}))

vi.mock("$lib/server/tasks/queue", () => ({
	enqueueTaskRun: enqueueTaskRunMock,
}))

const { POST } = await import("./route")

beforeEach(() => {
	ensureTaskQueueStartedMock.mockReset()
	wakeTaskQueueMock.mockReset()
	enqueueTaskRunMock.mockReset()
	ensureTaskQueueStartedMock.mockResolvedValue(undefined)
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
			eligibleAt: 1000,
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
		request: new Request("http://test/api/task-queue", {
			method: "POST",
			body: JSON.stringify(body),
			headers: { "content-type": "application/json" },
		}),
	} as unknown as Parameters<typeof POST>[0])
}

describe("/api/task-queue", () => {
	it("enqueues one task and wakes the worker", async () => {
		const res = await postJson({
			task: "worker",
			inputs: { symbol: "AIR.EU", rank: 7 },
			title: "Generate queries for AIR.EU",
			dedupe_key: "worker:AIR.EU",
			priority: "3.8",
		})

		expect(res.status).toBe(201)
		expect(enqueueTaskRunMock).toHaveBeenCalledWith({
			task: "worker",
			inputs: { symbol: "AIR.EU", rank: "7" },
			title: "Generate queries for AIR.EU",
			dedupeKey: "worker:AIR.EU",
			priority: 3,
		})
		expect(wakeTaskQueueMock).toHaveBeenCalledTimes(1)
		expect(await res.json()).toMatchObject({
			ok: true,
			item: {
				taskId: "worker",
				inputs: { symbol: "AIR.EU", rank: "7" },
				dedupeKey: "worker:AIR.EU",
			},
		})
	})

	it("enqueues a batch of task items", async () => {
		const res = await postJson({
			items: [
				{ task: "worker", inputs: { symbol: "AIR.EU" } },
				{ task: "worker", inputs: { symbol: "HO.EU" }, dedupeKey: "worker:HO.EU" },
			],
		})

		expect(res.status).toBe(201)
		expect(enqueueTaskRunMock).toHaveBeenCalledTimes(2)
		expect(wakeTaskQueueMock).toHaveBeenCalledTimes(1)
		expect(await res.json()).toMatchObject({
			ok: true,
			items: [
				{ taskId: "worker", inputs: { symbol: "AIR.EU" } },
				{ taskId: "worker", dedupeKey: "worker:HO.EU" },
			],
		})
	})

	it.each(["eligibleAt", "eligible_at"])("rejects delayed scheduling via %s before enqueueing", async (field) => {
		await expect(postJson({ task: "worker", [field]: 1714464000 })).rejects.toMatchObject({ status: 400 })
		expect(enqueueTaskRunMock).not.toHaveBeenCalled()
		expect(ensureTaskQueueStartedMock).not.toHaveBeenCalled()
	})

	it("rejects object-valued task inputs instead of stringifying them", async () => {
		await expect(
			postJson({
				task: "worker",
				inputs: { payload: { nested: true } },
			}),
		).rejects.toMatchObject({ status: 400 })

		expect(ensureTaskQueueStartedMock).not.toHaveBeenCalled()
		expect(enqueueTaskRunMock).not.toHaveBeenCalled()
	})
})
