import { describe, expect, it, vi, beforeEach } from "vitest"
import type { EnqueuePlaybookInput } from "$lib/server/playbooks/queue"

const ensurePlaybookQueueStartedMock = vi.hoisted(() => vi.fn())
const wakePlaybookQueueMock = vi.hoisted(() => vi.fn())
const enqueuePlaybookRunMock = vi.hoisted(() => vi.fn())

vi.mock("$lib/server/playbooks/queue-worker", () => ({
	ensurePlaybookQueueStarted: ensurePlaybookQueueStartedMock,
	wakePlaybookQueue: wakePlaybookQueueMock,
}))

vi.mock("$lib/server/playbooks/queue", () => ({
	enqueuePlaybookRun: enqueuePlaybookRunMock,
}))

const { POST } = await import("./route")

beforeEach(() => {
	ensurePlaybookQueueStartedMock.mockReset()
	wakePlaybookQueueMock.mockReset()
	enqueuePlaybookRunMock.mockReset()
	ensurePlaybookQueueStartedMock.mockResolvedValue(undefined)
	enqueuePlaybookRunMock.mockImplementation((input: EnqueuePlaybookInput) =>
		Promise.resolve({
			id: `item-${enqueuePlaybookRunMock.mock.calls.length}`,
			scheduleId: `playbook:${input.playbook}:queue`,
			playbookId: input.playbook,
			runAsUserId: "ari",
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
		request: new Request("http://test/api/playbook-queue", {
			method: "POST",
			body: JSON.stringify(body),
			headers: { "content-type": "application/json" },
		}),
	} as unknown as Parameters<typeof POST>[0])
}

describe("/api/playbook-queue", () => {
	it("enqueues one playbook and wakes the worker", async () => {
		const res = await postJson({
			playbook: "worker",
			inputs: { symbol: "AIR.EU", rank: 7, entities: ["Daphne", "Aristeidis"] },
			title: "Generate queries for AIR.EU",
			dedupe_key: "worker:AIR.EU",
			priority: "3.8",
		})

		expect(res.status).toBe(201)
		expect(enqueuePlaybookRunMock).toHaveBeenCalledWith({
			playbook: "worker",
			inputs: { symbol: "AIR.EU", rank: "7", entities: '["Daphne","Aristeidis"]' },
			title: "Generate queries for AIR.EU",
			dedupeKey: "worker:AIR.EU",
			priority: 3,
		})
		expect(wakePlaybookQueueMock).toHaveBeenCalledTimes(1)
		expect(await res.json()).toMatchObject({
			ok: true,
			item: {
				playbookId: "worker",
				inputs: { symbol: "AIR.EU", rank: "7", entities: '["Daphne","Aristeidis"]' },
				dedupeKey: "worker:AIR.EU",
			},
		})
	})

	it("enqueues a batch of playbook items", async () => {
		const res = await postJson({
			items: [
				{ playbook: "worker", inputs: { symbol: "AIR.EU" } },
				{ playbook: "worker", inputs: { symbol: "HO.EU" }, dedupeKey: "worker:HO.EU" },
			],
		})

		expect(res.status).toBe(201)
		expect(enqueuePlaybookRunMock).toHaveBeenCalledTimes(2)
		expect(wakePlaybookQueueMock).toHaveBeenCalledTimes(1)
		expect(await res.json()).toMatchObject({
			ok: true,
			items: [
				{ playbookId: "worker", inputs: { symbol: "AIR.EU" } },
				{ playbookId: "worker", dedupeKey: "worker:HO.EU" },
			],
		})
	})

	it.each(["eligibleAt", "eligible_at"])("rejects delayed scheduling via %s before enqueueing", async (field) => {
		await expect(postJson({ playbook: "worker", [field]: 1714464000 })).rejects.toMatchObject({ status: 400 })
		expect(enqueuePlaybookRunMock).not.toHaveBeenCalled()
		expect(ensurePlaybookQueueStartedMock).not.toHaveBeenCalled()
	})

	it("rejects object-valued playbook inputs instead of stringifying them", async () => {
		await expect(
			postJson({
				playbook: "worker",
				inputs: { payload: { nested: true } },
			}),
		).rejects.toMatchObject({ status: 400 })

		expect(ensurePlaybookQueueStartedMock).not.toHaveBeenCalled()
		expect(enqueuePlaybookRunMock).not.toHaveBeenCalled()
	})
})
