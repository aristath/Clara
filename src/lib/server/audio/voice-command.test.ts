import { beforeEach, expect, it, vi } from "vitest"
import { requireVoiceChat, stripWakePhrase, submitVoiceCommand } from "./voice-command"
import type { Asset } from "$lib/types/chat"
const mocks = vi.hoisted(() => ({
	get: vi.fn(),
	locked: vi.fn(),
	append: vi.fn(),
	load: vi.fn(),
	steerable: vi.fn(),
	running: vi.fn(),
	start: vi.fn(),
	enqueue: vi.fn(),
	onComplete: vi.fn<(callback: (run: { sessionId: string }) => void) => () => void>(),
}))
vi.mock("../chat/sessions", () => ({
	getChatSession: mocks.get,
	chatSessionIsLocked: mocks.locked,
	appendChatMessage: mocks.append,
	loadChatMessages: mocks.load,
}))
vi.mock("../chat/runner", () => ({
	getSteerableChatRun: mocks.steerable,
	hasRunningChatRun: mocks.running,
	startPersistentChatRun: mocks.start,
	enqueueSteer: mocks.enqueue,
}))
vi.mock("../chat/run-state", () => ({ onChatRunComplete: mocks.onComplete }))
const asset = { id: "owned", filename: "command.wav", mimeType: "audio/wav", url: "/api/assets/owned" } as Asset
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
it("persists an audio attachment and starts the selected chat through its ordinary execution path", () => {
	submitVoiceCommand("selected", "Hello", asset)
	expect(mocks.append).toHaveBeenCalledWith(
		"selected",
		"user",
		expect.objectContaining({
			parts: [
				{ type: "text", text: "Hello" },
				expect.objectContaining({ type: "audio", assetId: "owned", transcript: "Hello" }),
			],
		}),
	)
	expect(mocks.start).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "selected", agentId: "agent" }))
	expect((mocks.start.mock.results[0].value as { run: Record<string, unknown> }).run).not.toHaveProperty("voiceReply")
})
it("steers an active turn synchronously without starting a second run", () => {
	const run = {}
	mocks.steerable.mockReturnValue(run)
	submitVoiceCommand("selected", "Hello", asset)
	expect(mocks.enqueue).toHaveBeenCalledWith(run, expect.objectContaining({ messageId: 42 }))
	expect(mocks.start).not.toHaveBeenCalled()
})
it("refuses missing, locked or archived chats before writing a message", () => {
	mocks.get.mockReturnValue(null)
	expect(() => requireVoiceChat("other-user-chat")).toThrow(/missing/)
	mocks.get.mockReturnValue({ archived_at: 1 })
	expect(() => submitVoiceCommand("selected", "Hello", asset)).toThrow(/archived/)
	mocks.get.mockReturnValue({})
	mocks.locked.mockReturnValue(true)
	expect(() => submitVoiceCommand("selected", "Hello", asset)).toThrow(/locked/)
	mocks.locked.mockReturnValue(false)
	expect(mocks.append).not.toHaveBeenCalled()
})

it("persists utterances while a reply finishes and starts one follow-up autonomously", async () => {
	const unsubscribe = vi.fn()
	mocks.onComplete.mockReturnValue(unsubscribe)
	mocks.running.mockReturnValue(true)
	submitVoiceCommand("selected", "First", asset)
	submitVoiceCommand("selected", "Second", asset)
	expect(mocks.append).toHaveBeenCalledTimes(2)
	expect(mocks.start).not.toHaveBeenCalled()
	expect(mocks.onComplete).toHaveBeenCalledOnce()
	mocks.running.mockReturnValue(false)
	mocks.onComplete.mock.calls[0][0]({ sessionId: "selected" })
	await Promise.resolve()
	expect(unsubscribe).toHaveBeenCalledOnce()
	expect(mocks.start).toHaveBeenCalledOnce()
})
