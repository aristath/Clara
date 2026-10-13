import { expect, it, vi } from "vitest"
vi.mock("../observability/chat-run-history", async (original) => ({
	...(await original<typeof import("../observability/chat-run-history")>()),
	createChatRunRecord: vi.fn(),
	finishChatRunRecord: vi.fn(),
}))
import { createEphemeralChatRun, finishRun, stopChatRuns } from "./run-state"

it("rejects new runs and waits for aborted inference to persist its terminal state", async () => {
	const run = createEphemeralChatRun()
	let stopped = false
	const closing = stopChatRuns().then(() => {
		stopped = true
	})
	expect(run.abort.signal.aborted).toBe(true)
	expect(run.acceptingSteers).toBe(false)
	expect(() => createEphemeralChatRun()).toThrow("Clara is shutting down")
	await Promise.resolve()
	expect(stopped).toBe(false)
	finishRun(run, "cancelled")
	await closing
	expect(stopped).toBe(true)
	expect(run.status).toBe("cancelled")
})
