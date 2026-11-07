import { expect, it, vi } from "vitest"
import { fixtureSession } from "./file-test-support"
import { chatStore } from "./file-store"
import { finishRun, emitRunText } from "./run-state"
import { recoverUnavailableChat } from "./live-test-support"
import { runWithUserContext } from "../core/users"
const execution = vi.hoisted(() => ({ run: vi.fn<(run: import("./run-state").ChatRun) => Promise<void>>() }))
vi.mock("./execution", () => ({ executeChatRun: execution.run }))
import { startPersistentChatRun } from "./runner"
it("reattaches to the same runner and completion promise without another execution", async () => {
	fixtureSession(chatStore(), "chat")
	let release!: () => void
	execution.run.mockImplementation(
		() =>
			new Promise<void>((resolve) => {
				release = resolve
			}),
	)
	const first = await startPersistentChatRun({ sessionId: "chat", messages: [] }, "accepted-run")
	const replay = await startPersistentChatRun({ sessionId: "chat", messages: [] }, "accepted-run")
	expect(replay.run).toBe(first.run)
	expect(replay.completion).toBe(first.completion)
	expect(execution.run).toHaveBeenCalledOnce()
	void (await finishRun(first.run, "done"))
	release()
	await first.completion
	expect((await startPersistentChatRun({ sessionId: "chat", messages: [] }, "accepted-run")).run.status).toBe("done")
	expect(execution.run).toHaveBeenCalledOnce()
})

it("holds execution completion until a retained final publication recovers", async () => {
	fixtureSession(chatStore(), "recovering")
	let completed = false
	execution.run.mockImplementation(async (run) => {
		await emitRunText(run, "Retained until publication.")
		await recoverUnavailableChat(
			run,
			() => finishRun(run, "done"),
			async () => {
				expect(run.status).toBe("running")
				expect(run.pendingMessageEvents).toEqual([{ type: "text", text: "Retained until publication." }])
				expect(completed).toBe(false)
				// A separate profile remains usable while this one's actual storage is unavailable.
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
	})
	const { run, completion } = await startPersistentChatRun(
		{ sessionId: "recovering", messages: [] },
		"recovering-run",
	)
	void completion.then(() => {
		completed = true
	})
	await completion
	expect(run.status).toBe("done")
	expect(chatStore().messages("recovering")[0].content.parts).toEqual([
		{ type: "text", text: "Retained until publication." },
	])
})
