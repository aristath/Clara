import type { ServerResponse } from "node:http"
import { once } from "node:events"
import { afterEach, expect, it, vi } from "vitest"
import { fixtureSession } from "./file-test-support"
import { chatStore } from "./file-store"
import { finishRun, emitRunText, stopChatRuns } from "./run-state"
import { recoverUnavailableChat } from "./live-test-support"
import { runWithUserContext } from "../core/users"
import { startPersistentChatRun } from "./runner"
import { nativeChatModel } from "./native-model-test-support"

const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup()
})

async function modelFixture() {
	const model = await nativeChatModel()
	cleanups.push(model.close)
	return model.requests
}
function text(response: ServerResponse, content: string) {
	response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content } }] })}\n\n`)
}

it("reattaches to the same runner and completion promise without another execution", async () => {
	const requests = await modelFixture()
	fixtureSession(chatStore(), "chat")
	const first = await startPersistentChatRun({ sessionId: "chat", messages: [] }, "accepted-run")
	await vi.waitFor(() => expect(requests).toHaveLength(1), { timeout: 5000 })
	const replay = await startPersistentChatRun({ sessionId: "chat", messages: [] }, "accepted-run")
	expect(replay.run).toBe(first.run)
	expect(replay.completion).toBe(first.completion)
	expect(requests).toHaveLength(1)
	text(requests[0], "Native answer.")
	requests[0].end("data: [DONE]\n\n")
	await first.completion
	expect((await startPersistentChatRun({ sessionId: "chat", messages: [] }, "accepted-run")).run.status).toBe("done")
	expect(requests).toHaveLength(1)
})

it("holds execution completion until a retained final publication recovers", async () => {
	const requests = await modelFixture()
	fixtureSession(chatStore(), "recovering")
	let completed = false
	const { run, completion } = await startPersistentChatRun(
		{ sessionId: "recovering", messages: [] },
		"recovering-run",
	)
	void completion.then(() => {
		completed = true
	})
	await vi.waitFor(() => expect(requests).toHaveLength(1), { timeout: 5000 })
	await recoverUnavailableChat(
		run,
		async () => {
			// Remove the destination before sending the answer, so a flush timer
			// cannot publish it between a pending-state assertion and the outage.
			text(requests[0], "Retained until publication.")
			requests[0].end("data: [DONE]\n\n")
			await completion
		},
		async () => {
			expect(run.status).toBe("running")
			expect(run.pendingMessageEvents).toEqual([{ type: "text", text: "Retained until publication." }])
			expect(completed).toBe(false)
			await runWithUserContext("healthy-during-publication-outage", async () => {
				const { createPersistentChatRun } = await import("./run-state")
				fixtureSession(chatStore(), "healthy")
				const healthy = await createPersistentChatRun("healthy")
				await emitRunText(healthy, "Healthy output")
				await finishRun(healthy, "done")
				expect(chatStore().messages("healthy")[0].content.parts).toEqual([
					{ type: "text", text: "Healthy output" },
				])
			})
		},
	)
	expect({ status: run.status, error: run.error }).toEqual({ status: "done", error: undefined })
	expect(chatStore().messages("recovering")[0].content.parts).toEqual([
		{ type: "text", text: "Retained until publication." },
	])
	expect(requests).toHaveLength(1)
})

it("waits for native cancellation when the application shuts down", async () => {
	const requests = await modelFixture()
	fixtureSession(chatStore(), "shutdown")
	const { run, completion } = await startPersistentChatRun({ sessionId: "shutdown", messages: [] }, "shutdown-run")
	await vi.waitFor(() => expect(requests).toHaveLength(1), { timeout: 5000 })
	const disconnected = once(requests[0], "close")
	await stopChatRuns()
	await Promise.all([completion, disconnected])
	expect(run.status).toBe("cancelled")
	expect(run.abort.signal.aborted).toBe(true)
	expect(requests).toHaveLength(1)
})
