import { expect, it } from "vitest"
import { createEphemeralChatRun, finishRun, stopChatRuns } from "./run-state"

it("rejects new runs and waits for aborted inference to persist its terminal state", async () => {
	const run = await createEphemeralChatRun()
	let stopped = false
	const closing = stopChatRuns().then(() => {
		stopped = true
	})
	await expect.poll(() => run.abort.signal.aborted).toBe(true)
	expect(run.acceptingSteers).toBe(false)
	await expect(createEphemeralChatRun()).rejects.toThrow("Clara is shutting down")
	await Promise.resolve()
	expect(stopped).toBe(false)
	await finishRun(run, "cancelled")
	await closing
	expect(stopped).toBe(true)
	expect(run.status).toBe("cancelled")
})
