import { beforeEach, expect, it, vi } from "vitest"

const start = vi.hoisted(() => vi.fn())
vi.mock("$lib/server/chat/runner", () => ({ startPersistentChatRun: start }))
const { jobContextEffect } = await import("./job-context")

beforeEach(() => {
	start.mockReset()
	start.mockResolvedValue({ completion: Promise.resolve() })
})

it("submits native continuation plans unchanged through the existing dispatcher", async () => {
	const plan = {
		sessionId: "chat",
		messages: [],
		toolFailureIds: [12, 13],
		agentId: "worker",
		toolPermissionScope: { profile: "restricted" },
	}
	await expect(jobContextEffect({ command: "continue", plans: [plan] })).resolves.toBeNull()
	expect(start).toHaveBeenCalledExactlyOnceWith(plan)
})

it("defers a raced user-queue admission while allowing other native plans", async () => {
	start.mockRejectedValueOnce(Object.assign(new Error("Newer queued input"), { code: "chat_run_busy" }))
	const first = { sessionId: "busy", messages: [], toolFailureIds: [12] }
	const second = { sessionId: "ready", messages: [], toolFailureIds: [13] }
	await expect(jobContextEffect({ command: "continue", plans: [first, second] })).resolves.toBeNull()
	expect(start.mock.calls).toEqual([[first], [second]])
})

it("retains dispatch failures while continuing healthy plans and rejects unavailable native plans", async () => {
	start.mockRejectedValueOnce(new Error("Storage temporarily unavailable"))
	const first = { sessionId: "damaged", messages: [] }
	const second = { sessionId: "healthy", messages: [] }
	await expect(jobContextEffect({ command: "continue", plans: [first, second] })).rejects.toThrow(
		"Storage temporarily unavailable",
	)
	expect(start.mock.calls).toEqual([[first], [second]])
	await expect(jobContextEffect({ command: "continue" })).rejects.toThrow("Native continuation plans are unavailable")
})
