import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { normalizeContent, type ToolPermissionProfileId } from "@clara/shared"
import type { ToolJobMetadata } from "../tools/jobs/store"
import type { ChatRequestBody } from "./execution"
const mocks = vi.hoisted(() => ({
	start: vi.fn<
		(body: ChatRequestBody & { sessionId: string }, runId?: string) => { run: ChatRun; completion: Promise<void> }
	>(),
	jobs: [] as ToolJobMetadata[],
	event: null as { status: string } | null,
}))
vi.mock("./runner", async () => ({ ...(await import("./run-state")), startPersistentChatRun: mocks.start }))
vi.mock("../tools/jobs/runtime-store", () => ({
	getToolJobStore: () => ({ sessionJobs: () => mocks.jobs, files: { get: () => ({ event: mocks.event }) } }),
}))
vi.mock("../core/users", async () => ({
	...(await vi.importActual<typeof import("../core/users")>("../core/users")),
	loadProfiles: () => Promise.resolve([{ id: "user-1" }]),
}))
import { currentUserId, runWithUserContext } from "../core/users"
import { chatStore } from "./file-store"
import { fixtureSession } from "./file-test-support"
import { createPersistentChatRun, emitRunParts, finishRun, getChatRun, type ChatRun } from "./run-state"
import {
	followUpAvailable,
	followUpSeconds,
	requestFollowUp,
	runFollowUpTick,
	startFollowUps,
	stopFollowUps,
} from "./follow-ups"
import { cancelFollowUp, readFollowUp, saveFollowUp } from "./follow-up-store"
import { queueChatMessage } from "./message-queue"
import { followUpTools } from "../tools/follow-up"

let sequence = 0,
	id: string,
	source: ChatRun
beforeEach(() => {
	vi.useFakeTimers()
	vi.setSystemTime(10_000)
	id = `follow-up-${++sequence}`
	mocks.jobs = []
	mocks.event = null
	mocks.start.mockReset()
	fixtureSession(chatStore(), id)
	chatStore().appendMessage(id, "user", normalizeContent("Give me a moment."))
	source = createPersistentChatRun(id)
	emitRunParts(source, [{ type: "text", text: "Take your time." }])
	mocks.start.mockImplementation((body, runId) => {
		expect(currentUserId()).toBe(source.userId)
		const run = createPersistentChatRun(body.sessionId, runId)
		emitRunParts(run, [{ type: "text", text: "A later thought." }])
		finishRun(run, "done")
		return { run, completion: Promise.resolve() }
	})
})
afterEach(async () => {
	await stopFollowUps()
	cancelFollowUp(chatStore().directory, id)
	const run = getChatRun(null, id)
	if (run?.status === "running") finishRun(run, "cancelled")
	vi.useRealTimers()
})
function choose(seconds: unknown = 30, call = "first") {
	return requestFollowUp(id, source.assistantMessageId, call, seconds)
}
function row() {
	return readFollowUp(chatStore().directory, id)!
}
function finish() {
	finishRun(source, "done")
	runFollowUpTick()
}

it.each([
	[undefined, 30],
	[null, 30],
	[-1, 30],
	[NaN, 30],
	[Infinity, 30],
	["bad", 30],
	[true, 30],
	[0, 0],
	[0.25, 0.25],
	["2.5", 2.5],
	[Number.MAX_VALUE, Number.MAX_VALUE],
])("normalizes seconds %s to %s", (input, expected) => {
	expect(followUpSeconds(input)).toBe(expected)
})
it("starts the countdown after the complete turn and pending jobs/result delivery, not emission", () => {
	choose(0.5)
	vi.setSystemTime(20_000)
	runFollowUpTick()
	expect(row().dueAt).toBeNull()
	finishRun(source, "done")
	mocks.jobs = [
		{
			id: "speech",
			createdAt: 10_001,
			updatedAt: 20_000,
			mode: "async",
			status: "running",
			deliveredAt: null,
		} as ToolJobMetadata,
	]
	runFollowUpTick()
	expect(row().dueAt).toBeNull()
	vi.setSystemTime(25_000)
	mocks.jobs[0].status = "succeeded"
	mocks.jobs[0].updatedAt = 25_000
	runFollowUpTick()
	expect(row().dueAt).toBeNull()
	mocks.jobs[0].deliveredAt = 25_000
	mocks.event = { status: "running" }
	runFollowUpTick()
	expect(row().dueAt).toBeNull()
	mocks.event = { status: "done" }
	runFollowUpTick()
	expect(row().dueAt).toBe(25_500)
	vi.setSystemTime(25_499)
	runFollowUpTick()
	expect(mocks.start).not.toHaveBeenCalled()
	vi.setSystemTime(25_500)
	runFollowUpTick()
	expect(mocks.start).toHaveBeenCalledOnce()
})
it("replaces the pending choice, ignores replayed invocations, and creates one new assistant response without a user", () => {
	choose(60)
	choose(0, "latest")
	expect(choose(60)).toBe(60)
	expect(row().requests.at(-1)?.seconds).toBe(0)
	finish()
	runFollowUpTick()
	runFollowUpTick()
	expect(mocks.start).toHaveBeenCalledOnce()
	expect(mocks.start.mock.calls[0][0]).toMatchObject({
		sessionId: id,
		newThoughtMessageId: source.assistantMessageId,
		followUp: true,
	})
	expect(
		chatStore()
			.messages(id)
			.map((m) => m.role),
	).toEqual(["user", "assistant", "assistant"])
	expect(row().status).toBe("finished")
})
it("allows another explicit follow-up from a follow-up generation", () => {
	choose(0)
	mocks.start.mockImplementationOnce((body, runId) => {
		const run = createPersistentChatRun(body.sessionId, runId)
		emitRunParts(run, [{ type: "text", text: "Still thinking." }])
		requestFollowUp(id, run.assistantMessageId, "second-choice", 60)
		finishRun(run, "done")
		return { run, completion: Promise.resolve() }
	})
	finish()
	expect(row().status).toBe("pending")
	runFollowUpTick()
	expect(row().dueAt).toBe(70_000)
})
it("cancels when a reply is accepted into the queue even if it has not entered the transcript", () => {
	choose(0)
	finishRun(source, "done")
	queueChatMessage({ sessionId: id, requestId: `reply-${id}`, content: normalizeContent("I'm back.") })
	expect(row().status).toBe("cancelled")
	runFollowUpTick()
	expect(mocks.start).not.toHaveBeenCalled()
})
it("a reply at the due instant wins before synchronous admission; runtime receipts do not cancel it", () => {
	choose(1)
	finish()
	chatStore().updateMessage(id, source.assistantMessageId, (m) => {
		m.reaction = "love"
	})
	expect(row().status).toBe("pending")
	vi.setSystemTime(11_000)
	chatStore().appendMessage(id, "user", normalizeContent("Actually, continue with this instead."))
	runFollowUpTick()
	expect(mocks.start).not.toHaveBeenCalled()
})
it("keeps a scheduled follow-up when runtime receipts are attached to its completed source response", () => {
	choose(60)
	finish()
	chatStore().updateMessage(id, source.assistantMessageId, (message) => {
		message.content.parts.push({
			type: "tool_result",
			id: "late-result",
			name: "read_doc",
			result: "Saved runtime observation",
		})
	})
	expect(row().status).toBe("pending")
})
it.each(["cancelled", "error"] as const)("does not arm after a %s source turn", (status) => {
	choose(0)
	finishRun(source, status)
	runFollowUpTick()
	expect(row().status).toBe("cancelled")
	expect(mocks.start).not.toHaveBeenCalled()
})
it.each(["revert", "replace", "archive", "delete", "edit"])(
	"invalidates a schedule on %s without resurrecting it",
	(change) => {
		choose(60)
		finish()
		const original = chatStore().read(id)!
		if (change === "delete") chatStore().delete(id)
		else
			chatStore().update(id, (chat) => {
				if (change === "archive") chat.metadata.archived_at = Date.now()
				else if (change === "edit")
					chat.messages.find((m) => m.id === source.assistantMessageId)!.content =
						normalizeContent("Edited response")
				else chat.messages = chat.messages.filter((m) => m.id !== source.assistantMessageId)
			})
		if (change === "delete") expect(row()).toBeNull()
		else expect(row().status).toBe("cancelled")
		expect(() => chatStore().write(original)).toThrow(/concurrently|deleted/)
		vi.setSystemTime(100_000)
		runFollowUpTick()
		expect(mocks.start).not.toHaveBeenCalled()
	},
)
it("waits for a busy chat, then uses its latest completed response as the continuation anchor", () => {
	choose(0)
	finishRun(source, "done")
	const busy = createPersistentChatRun(id)
	emitRunParts(busy, [{ type: "text", text: "Another thought already in progress." }])
	runFollowUpTick()
	expect(mocks.start).not.toHaveBeenCalled()
	finishRun(busy, "done")
	runFollowUpTick()
	expect(mocks.start.mock.calls[0][0].newThoughtMessageId).toBe(busy.assistantMessageId)
})
it("recovers an unstarted durable claim using its original ID, but never resubmits a recorded or partially registered run", () => {
	choose(0)
	finishRun(source, "done")
	saveFollowUp(chatStore().directory, { ...row(), status: "claimed", runId: "claimed-follow-up" })
	runFollowUpTick()
	runFollowUpTick()
	expect(mocks.start).toHaveBeenCalledOnce()
	expect(mocks.start.mock.calls[0][1]).toBe("claimed-follow-up")
	saveFollowUp(chatStore().directory, { ...row(), status: "claimed" })
	runFollowUpTick()
	expect(mocks.start).toHaveBeenCalledOnce()
	saveFollowUp(chatStore().directory, { ...row(), status: "claimed", runId: "placeholder-only" })
	chatStore().appendMessage(id, "assistant", normalizeContent(""), { requestId: "run:placeholder-only" })
	runFollowUpTick()
	expect(mocks.start).toHaveBeenCalledOnce()
})
it("persists an unarmed choice until normal source completion, handles huge delays without overflow or firing, and works without a browser", async () => {
	choose(Number.MAX_VALUE)
	finish()
	expect(Number.isFinite(row().dueAt)).toBe(true)
	expect(runFollowUpTick()).toBe(1000)
	// Simulate reconstructing the scheduler; its complete state is in ordinary durable records.
	startFollowUps()
	await vi.advanceTimersByTimeAsync(5000)
	await stopFollowUps()
	expect(mocks.start).not.toHaveBeenCalled()
	saveFollowUp(chatStore().directory, { ...row(), dueAt: Date.now() })
	startFollowUps()
	await vi.advanceTimersByTimeAsync(1)
	expect(mocks.start).toHaveBeenCalledOnce()
})
it("schedules and runs strictly within the owning account", () => {
	choose(0)
	finishRun(source, "done")
	runWithUserContext("other", () => {
		runFollowUpTick()
		expect(mocks.start).not.toHaveBeenCalled()
	})
	runFollowUpTick()
	expect(mocks.start).toHaveBeenCalledOnce()
})
it.each(["inner_thought", "autonomy", "worker"])("does not advertise or execute in %s sessions", (kind) => {
	chatStore().update(id, (chat) => {
		chat.metadata.meta.system =
			kind === "autonomy"
				? { kind, autonomyKind: "generic", ownerUserId: "user-1" }
				: kind === "worker"
					? { kind, jobId: "branch", ownerUserId: "user-1", profile: "chat" satisfies ToolPermissionProfileId }
					: { kind, ownerUserId: "clara" }
	})
	expect(followUpAvailable(id)).toBe(false)
	expect(() => choose()).toThrow("normal")
})
it("requires inline provenance and returns a concise scheduling receipt, not completed delivery", () => {
	const ctx = { sessionId: id, messageId: source.assistantMessageId, invocationId: "inline-test" }
	expect(() => followUpTools[0].execute({}, ctx)).toThrow("<follow-up")
	expect(followUpTools[0].execute({}, { ...ctx, inlineAction: true })).toMatchObject({
		ok: true,
		text: "Follow-up scheduled: 30s after this turn finishes.",
		data: { seconds: 30, due_at: null },
	})
})
