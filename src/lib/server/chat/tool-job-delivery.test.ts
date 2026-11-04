import { getToolJobStore } from "../tools/jobs/runtime-store"
import { resetTestChatFiles } from "./file-test-support"
import { fixtureAllRows } from ".//file-test-support"
import { chatStore } from ".//file-store"
import { fixtureSession, fixtureMessage } from ".//file-test-support"
import { beforeEach, expect, it, vi } from "vitest"
import type { ToolJobMetadata } from "../tools/jobs/store"
import { textContent, normalizeContent } from "@clara/shared"
const mocks = vi.hoisted(() => ({
	run: null as {
		status: string
		assistantMessageId: number
	} | null,
	emit: vi.fn(),
	activity: vi.fn(),
	resume: vi.fn(),
}))
vi.mock("./run-state", () => ({ getChatRun: () => mocks.run, emitRunParts: mocks.emit }))
vi.mock("../core/users", async () => ({
	...(await vi.importActual<typeof import("../core/users")>("../core/users")),
	currentUserId: () => "user-1",
}))
vi.mock("../observability/activity", () => ({ emitActivity: mocks.activity }))
vi.mock("./tool-result-files", () => ({
	materializeToolResult: (input: { result: string }) => ({ contextResult: input.result }),
}))
vi.mock("./assets", () => ({ getAsset: () => null }))
vi.mock("../tools/jobs/service", () => ({
	existingToolJobExecutor: () => ({ store: { enqueueResume: mocks.resume } }),
}))
const { deliverToolJob } = await import("./tool-job-delivery")
let messageId: number
beforeEach(() => {
	resetTestChatFiles(chatStore())
	vi.clearAllMocks()
	getToolJobStore()
	mocks.run = null
	fixtureSession(chatStore(), "a", "a", 1, 1, null)
	messageId = fixtureMessage(chatStore(), "a", "assistant", JSON.stringify(textContent("older step")), 1)
	mocks.activity.mockClear()
})
function job(): ToolJobMetadata {
	return {
		id: "job-1",
		callId: "call-1",
		name: "generate_image",
		status: "succeeded",
		updatedAt: 1,
		owner: { userId: "user-1", sessionId: "a", messageId, runId: "old-run" },
	} as ToolJobMetadata
}
it("publishes an owned notification after updating an older row, exactly once", async () => {
	await deliverToolJob(job())
	expect(mocks.activity).toHaveBeenCalledWith({
		type: "chat.message.updated",
		userId: "user-1",
		sessionId: "a",
		messageId,
		runId: "old-run",
	})
	const saved = fixtureAllRows(chatStore())
		.filter((row) => row.id === messageId)
		.map(({ content }) => ({ content }))
		.at(0) as {
		content: string
	}
	expect(normalizeContent(saved.content).parts).toContainEqual(
		expect.objectContaining({ id: "call-1", type: "tool_result" }),
	)
	await deliverToolJob(job())
	expect(mocks.activity).toHaveBeenCalledTimes(1)
})
it("defers to a running caller rather than projecting a second result", async () => {
	mocks.run = { status: "running", assistantMessageId: messageId }
	expect(await deliverToolJob(job())).toBe(false)
	expect(mocks.emit).not.toHaveBeenCalled()
	expect(mocks.activity).not.toHaveBeenCalled()
})
it("delivers an orphaned image receipt without scheduling a duplicate continuation", async () => {
	chatStore().updateMessage("a", messageId, (message) => {
		message.content = normalizeContent({
			parts: [
				{
					type: "tool_call",
					id: "call-1",
					name: "generate_image",
					args: {},
				},
			],
		})
	})
	await deliverToolJob(job())
	const receipt = chatStore()
		.messages("a")
		.find((m) => m.id === messageId)!
		.content.parts.find((p) => p.type === "tool_result")
	expect(receipt).toMatchObject({})
	expect(mocks.resume).not.toHaveBeenCalled()
})
