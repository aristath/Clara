import { expect, it, vi } from "vitest"
import { fixtureSession } from "./file-test-support"
import { chatStore } from "./file-store"
import { finishRun, emitRunText } from "./run-state"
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
	const first = startPersistentChatRun({ sessionId: "chat", messages: [] }, "accepted-run")
	const replay = startPersistentChatRun({ sessionId: "chat", messages: [] }, "accepted-run")
	expect(replay.run).toBe(first.run)
	expect(replay.completion).toBe(first.completion)
	expect(execution.run).toHaveBeenCalledOnce()
	void finishRun(first.run, "done")
	release()
	await first.completion
	expect(startPersistentChatRun({ sessionId: "chat", messages: [] }, "accepted-run").run.status).toBe("done")
	expect(execution.run).toHaveBeenCalledOnce()
})

it("holds execution completion until a retained final publication recovers", async () => {
	const native = await import("./state-engine")
	const original = native.conversationStateQuery
	let unavailable = true
	const spy = vi.spyOn(native, "conversationStateQuery").mockImplementation((action, fields, ...rest) => {
		if (action === "chatRun" && fields?.command === "finish" && unavailable)
			throw Object.assign(new Error("storage offline"), { storage: true })
		return original(action, fields, ...rest)
	})
	fixtureSession(chatStore(), "recovering")
	execution.run.mockImplementation(async (run) => {
		emitRunText(run, "Retained until publication.")
		await finishRun(run, "done")
	})
	const { run, completion } = startPersistentChatRun({ sessionId: "recovering", messages: [] }, "recovering-run")
	let completed = false
	void completion.then(() => {
		completed = true
	})
	await Promise.resolve()
	expect(run.status).toBe("running")
	expect(run.pendingMessageEvents).toEqual([{ type: "text", text: "Retained until publication." }])
	expect(completed).toBe(false)
	// Another conversation remains usable while this one's accepted work waits.
	const { createPersistentChatRun } = await import("./run-state")
	fixtureSession(chatStore(), "healthy")
	const healthy = createPersistentChatRun("healthy")
	emitRunText(healthy, "Healthy output")
	unavailable = false
	await finishRun(healthy, "done")
	await completion
	expect(run.status).toBe("done")
	expect(chatStore().messages("recovering")[0].content.parts).toEqual([
		{ type: "text", text: "Retained until publication." },
	])
	spy.mockRestore()
})
