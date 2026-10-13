import { beforeEach, expect, it, vi } from "vitest"
import type { ToolJobMetadata } from "../tools/jobs/store"
import { ToolJobStore } from "../tools/jobs/store"
import { textContent, normalizeContent } from "@clara/shared"

const mocks = vi.hoisted(() => ({
	run: null as { status: string; assistantMessageId: number } | null,
	emit: vi.fn(),
	activity: vi.fn(),
	handle: null as unknown as ReturnType<typeof import("../core/user-db").createSessionsDb>,
}))
vi.mock("../core/user-db", async () => {
	const actual = await vi.importActual<typeof import("../core/user-db")>("../core/user-db")
	mocks.handle = actual.createSessionsDb(":memory:")
	return { ...actual, getSessionsHandle: () => mocks.handle }
})
vi.mock("./run-state", () => ({ getChatRun: () => mocks.run, emitRunParts: mocks.emit }))
vi.mock("../core/users", async () => ({
	...(await vi.importActual<typeof import("../core/users")>("../core/users")),
	currentUserId: () => "user-1",
}))
vi.mock("../observability/activity", () => ({ emitActivity: mocks.activity }))
vi.mock("./tool-result-files", () => ({
	materializeToolResult: (input: { result: string }) => Promise.resolve({ contextResult: input.result }),
}))
vi.mock("./assets", () => ({ getAsset: () => null }))
vi.mock("../tools/jobs/service", () => ({ existingToolJobExecutor: () => undefined }))
const { deliverToolJob } = await import("./tool-job-delivery")
let messageId: number
beforeEach(() => {
	vi.clearAllMocks()
	new ToolJobStore(mocks.handle.db)
	mocks.run = null
	mocks.handle.db.prepare("DELETE FROM messages").run()
	mocks.handle.db.prepare("DELETE FROM sessions").run()
	mocks.handle.stmts.insertSession.run("a", "a", 1, 1, null)
	messageId = mocks.handle.stmts.insertMessage.run("a", "assistant", JSON.stringify(textContent("older step")), 1)
		.lastInsertRowid as number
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
	const saved = mocks.handle.db.prepare("SELECT content FROM messages WHERE id=?").get(messageId) as {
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
