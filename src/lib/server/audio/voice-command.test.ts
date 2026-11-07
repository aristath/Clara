import { beforeEach, expect, it, vi } from "vitest"
import { requireVoiceChat, submitVoiceCommand } from "./voice-command"
const mocks = vi.hoisted(() => ({
	get: vi.fn(),
	locked: vi.fn(),
	append: vi.fn(),
	load: vi.fn(),
	active: vi.fn(),
	abort: vi.fn(),
	running: vi.fn(),
	start: vi.fn(),
	onComplete: vi.fn<(callback: (run: { sessionId: string }) => void) => () => void>(),
}))
vi.mock("../chat/sessions", () => ({
	getChatSession: mocks.get,
	chatSessionIsLocked: mocks.locked,
	appendChatMessage: mocks.append,
	loadChatMessages: mocks.load,
}))
vi.mock("../chat/runner", () => ({
	getChatRun: mocks.active,
	abortChatRun: mocks.abort,
	hasRunningChatRun: mocks.running,
	startPersistentChatRun: mocks.start,
}))
vi.mock("../chat/run-state", () => ({ onChatRunComplete: mocks.onComplete }))
beforeEach(() => {
	vi.resetAllMocks()
	mocks.get.mockReturnValue({ id: "selected", agent_id: "agent" })
	mocks.append.mockReturnValue({ id: 42 })
	mocks.load.mockReturnValue([])
	mocks.onComplete.mockReturnValue(vi.fn())
	mocks.start.mockReturnValue({ run: {}, completion: Promise.resolve() })
})
it("persists only transcript text and starts the selected chat through its ordinary execution path", async () => {
	await submitVoiceCommand("selected", "Hello")
	expect(mocks.append).toHaveBeenCalledWith(
		"selected",
		"user",
		expect.objectContaining({
			parts: [{ type: "text", text: "Hello", source: "speech" }],
		}),
	)
	expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "selected", agentId: "agent" }))
	expect((mocks.start.mock.results[0].value as { run: Record<string, unknown> }).run).not.toHaveProperty("voiceReply")
})
it("interrupts an active turn and waits for cancellation before starting the new reply", async () => {
	const run = {}
	mocks.active.mockReturnValue(run)
	mocks.running.mockReturnValue(true)
	const unsubscribe = vi.fn()
	mocks.onComplete.mockReturnValue(unsubscribe)
	await submitVoiceCommand("selected", "Hello")
	expect(mocks.abort).toHaveBeenCalledWith(run)
	expect(mocks.append.mock.invocationCallOrder[0]).toBeLessThan(mocks.abort.mock.invocationCallOrder[0])
	expect(mocks.onComplete.mock.invocationCallOrder[0]).toBeLessThan(mocks.abort.mock.invocationCallOrder[0])
	expect(mocks.start).not.toHaveBeenCalled()
	mocks.running.mockReturnValue(false)
	mocks.onComplete.mock.calls[0][0]({ sessionId: "selected" })
	await Promise.resolve()
	expect(unsubscribe).toHaveBeenCalledOnce()
	expect(mocks.start).toHaveBeenCalledOnce()
})
it.each(["", "  ", "\n\t"])(
	"ignores empty transcripts without interrupting or changing pending replies: %j",
	async (text) => {
		mocks.active.mockReturnValue({})
		mocks.running.mockReturnValue(true)
		await submitVoiceCommand("selected", text)
		expect(mocks.append).not.toHaveBeenCalled()
		expect(mocks.abort).not.toHaveBeenCalled()
		expect(mocks.onComplete).not.toHaveBeenCalled()
		expect(mocks.start).not.toHaveBeenCalled()
	},
)

it("an empty transcript preserves the pending reply for a previously submitted message", async () => {
	mocks.running.mockReturnValue(true)
	await submitVoiceCommand("selected", "Actual words")
	await submitVoiceCommand("selected", "   ")
	mocks.running.mockReturnValue(false)
	mocks.onComplete.mock.calls[0][0]({ sessionId: "selected" })
	await Promise.resolve()
	expect(mocks.append).toHaveBeenCalledOnce()
	expect(mocks.start).toHaveBeenCalledOnce()
})

it("refuses missing, locked or archived chats before writing a message", async () => {
	mocks.get.mockReturnValue(null)
	expect(() => requireVoiceChat("other-user-chat")).toThrow(/missing/)
	mocks.get.mockReturnValue({ archived_at: 1 })
	await expect(submitVoiceCommand("selected", "Hello")).rejects.toThrow(/archived/)
	mocks.get.mockReturnValue({})
	mocks.locked.mockReturnValue(true)
	await expect(submitVoiceCommand("selected", "Hello")).rejects.toThrow(/locked/)
	mocks.locked.mockReturnValue(false)
	expect(mocks.append).not.toHaveBeenCalled()
})

it("persists utterances while a reply finishes and starts one follow-up autonomously", async () => {
	const unsubscribe = vi.fn()
	mocks.onComplete.mockReturnValue(unsubscribe)
	mocks.running.mockReturnValue(true)
	await submitVoiceCommand("selected", "First")
	await submitVoiceCommand("selected", "Second")
	expect(mocks.append).toHaveBeenCalledTimes(2)
	expect(mocks.start).not.toHaveBeenCalled()
	expect(mocks.onComplete).toHaveBeenCalledOnce()
	mocks.running.mockReturnValue(false)
	mocks.onComplete.mock.calls[0][0]({ sessionId: "selected" })
	await Promise.resolve()
	expect(unsubscribe).toHaveBeenCalledOnce()
	expect(mocks.start).toHaveBeenCalledOnce()
})
