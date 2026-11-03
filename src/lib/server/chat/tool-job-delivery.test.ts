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
it("finishes a historical pending receipt without confusing its acknowledgement with the result", async () => {
	chatStore().updateMessage("a", messageId, (message) => {
		message.content.parts.push({
			type: "tool_result",
			id: "call-1",
			name: "generate_image",
			result: 'Tool job accepted. Completion is pending.\n[data]\n{"job_id":"job-1"}',
		})
	})
	await deliverToolJob(job())
	await deliverToolJob(job())
	const parts = chatStore()
		.messages("a")
		.find((message) => message.id === messageId)!.content.parts
	expect(parts.filter((part) => part.type === "tool_result" && part.id === "call-1")).toHaveLength(1)
	expect(parts.filter((part) => part.type === "tool_result" && part.id === "job-result:job-1")).toHaveLength(1)
	expect(mocks.activity).toHaveBeenCalledOnce()
})
it.each([false, true])(
	"delivers an orphaned image receipt without scheduling a duplicate continuation (%s)",
	async (continueOnResult) => {
		chatStore().updateMessage("a", messageId, (message) => {
			message.content = normalizeContent({
				parts: [
					{
						type: "tool_call",
						id: "call-1",
						name: "generate_image",
						args: {},
						shortcode: {
							name: "image",
							raw: "<illustration>Test</illustration>",
							revision: "v1",
							notes: [],
							continue_on_result: continueOnResult,
						},
					},
				],
			})
		})
		await deliverToolJob(job())
		const receipt = chatStore()
			.messages("a")
			.find((m) => m.id === messageId)!
			.content.parts.find((p) => p.type === "tool_result")
		expect(receipt).toMatchObject({
			shortcode: { name: "image", callId: "call-1", status: "completed", jobId: "job-1" },
		})
		expect(mocks.resume).not.toHaveBeenCalled()
	},
)
