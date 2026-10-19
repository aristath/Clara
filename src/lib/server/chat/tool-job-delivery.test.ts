import { getToolJobStore } from "../tools/jobs/runtime-store"
import { resetTestChatFiles } from "./file-test-support"
import { fixtureAllRows } from ".//file-test-support"

import { chatStore } from ".//file-store"
import { fixtureSession, fixtureMessage } from ".//file-test-support"
import { beforeEach, expect, it, vi } from "vitest"
import type { ToolJobMetadata } from "../tools/jobs/store"
import { textContent, normalizeContent } from "@clara/shared"

const mocks = vi.hoisted(() => ({
	run: null as { status: string; assistantMessageId: number } | null,
	emit: vi.fn(),
	activity: vi.fn(),
	resume: vi.fn(),
	handle: null as unknown as ReturnType<typeof import("../core/user-db").createUserStateDb>,
}))
vi.mock("../core/user-db", async () => {
	const actual = await vi.importActual<typeof import("../core/user-db")>("../core/user-db")
	mocks.handle = actual.createUserStateDb(":memory:")
	return { ...actual, getUserStateHandle: () => mocks.handle }
})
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
})
function job(): ToolJobMetadata {
	return {
		id: "job-1",
		callId: "call-1",
		name: "generate_image",
		mode: "async",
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
		expect.objectContaining({ id: "job-result:job-1", type: "tool_result" }),
	)
	await deliverToolJob(job())
	expect(mocks.activity).toHaveBeenCalledTimes(1)
})
it("uses the existing stream for a current-row completion without asking clients to reload history", async () => {
	mocks.run = { status: "running", assistantMessageId: messageId }
	await deliverToolJob(job())
	expect(mocks.emit).toHaveBeenCalledOnce()
	expect(mocks.activity).not.toHaveBeenCalled()
})

it.each([false, true])(
	"attributes delayed shortcode results and only requests an opted-in continuation (%s)",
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
							raw: "<image>Test</image>",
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
		expect(mocks.resume).toHaveBeenCalledTimes(continueOnResult ? 1 : 0)
	},
)
