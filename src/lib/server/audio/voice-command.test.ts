import { beforeEach, expect, it, vi } from "vitest"
import { interruptVoiceReply, requireVoiceChat, stripWakePhrase, submitVoiceCommand } from "./voice-command"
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
	mocks.start.mockReturnValue({ run: {}, completion: Promise.resolve() })
})
it.each([
	["Clara. Tell me the time.", "Tell me the time."],
	["CLARA, Καλημέρα", "Καλημέρα"],
	["Clarabelle is here", "Clarabelle is here"],
	["Tell Clara the time", "Tell Clara the time"],
	["Clara!", ""],
])("strips only a leading complete wake phrase: %s", (input, expected) => {
	expect(stripWakePhrase(input, "Clara")).toBe(expected)
})
it("persists only transcript text and starts the selected chat through its ordinary execution path", () => {
	submitVoiceCommand("selected", "Hello")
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
	submitVoiceCommand("selected", "Hello")
	expect(mocks.abort).toHaveBeenCalledWith(run)
	expect(mocks.onComplete.mock.invocationCallOrder[0]).toBeLessThan(mocks.abort.mock.invocationCallOrder[0])
	expect(mocks.start).not.toHaveBeenCalled()
	mocks.running.mockReturnValue(false)
	mocks.onComplete.mock.calls[0][0]({ sessionId: "selected" })
	await Promise.resolve()
	expect(unsubscribe).toHaveBeenCalledOnce()
	expect(mocks.start).toHaveBeenCalledOnce()
})
it("interrupts on speech onset without persisting text or scheduling a reply", () => {
	const run = {}
	mocks.active.mockReturnValue(run)
	interruptVoiceReply("selected")
	expect(mocks.abort).toHaveBeenCalledWith(run)
	expect(mocks.append).not.toHaveBeenCalled()
	expect(mocks.start).not.toHaveBeenCalled()
	expect(mocks.onComplete).not.toHaveBeenCalled()
})

it.each([false, true])(
	"speech onset cancels a pending voice restart even if completion was already delivered: %s",
	async (completed) => {
		const unsubscribe = vi.fn()
		mocks.onComplete.mockReturnValue(unsubscribe)
		mocks.running.mockReturnValue(true)
		submitVoiceCommand("selected", "Previous utterance")
		const onComplete = mocks.onComplete.mock.calls[0][0]
		if (completed) onComplete({ sessionId: "selected" })
		interruptVoiceReply("selected")
		mocks.running.mockReturnValue(false)
		if (!completed) onComplete({ sessionId: "selected" })
		await Promise.resolve()
		expect(unsubscribe).toHaveBeenCalledOnce()
		expect(mocks.start).not.toHaveBeenCalled()
		submitVoiceCommand("selected", "New combined utterance")
		expect(mocks.start).toHaveBeenCalledOnce()
	},
)

it("refuses missing, locked or archived chats before writing a message", () => {
	mocks.get.mockReturnValue(null)
	expect(() => requireVoiceChat("other-user-chat")).toThrow(/missing/)
	mocks.get.mockReturnValue({ archived_at: 1 })
	expect(() => submitVoiceCommand("selected", "Hello")).toThrow(/archived/)
	mocks.get.mockReturnValue({})
	mocks.locked.mockReturnValue(true)
	expect(() => submitVoiceCommand("selected", "Hello")).toThrow(/locked/)
	mocks.locked.mockReturnValue(false)
	expect(mocks.append).not.toHaveBeenCalled()
})

it("persists utterances while a reply finishes and starts one follow-up autonomously", async () => {
	const unsubscribe = vi.fn()
	mocks.onComplete.mockReturnValue(unsubscribe)
	mocks.running.mockReturnValue(true)
	submitVoiceCommand("selected", "First")
	submitVoiceCommand("selected", "Second")
	expect(mocks.append).toHaveBeenCalledTimes(2)
	expect(mocks.start).not.toHaveBeenCalled()
	expect(mocks.onComplete).toHaveBeenCalledOnce()
	mocks.running.mockReturnValue(false)
	mocks.onComplete.mock.calls[0][0]({ sessionId: "selected" })
	await Promise.resolve()
	expect(unsubscribe).toHaveBeenCalledOnce()
	expect(mocks.start).toHaveBeenCalledOnce()
})
