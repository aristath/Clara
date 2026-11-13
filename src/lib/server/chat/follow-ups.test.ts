import { createRunToolExposure } from "./tool-exposure"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { normalizeContent, type ToolPermissionProfileId } from "../../../../apps/clara-ui/src/browser/index.js"
import { copyFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import type { ChatRequestBody } from "./runner"
const mocks = vi.hoisted(() => ({
	start: vi.fn<
		(
			body: ChatRequestBody & { sessionId: string },
			runId?: string,
		) => Promise<{ run: ChatRun; completion: Promise<void> }>
	>(),
}))
vi.mock("./runner", async () => ({ ...(await import("./run-state")), startPersistentChatRun: mocks.start }))
vi.mock("../core/users", async () => ({
	...(await vi.importActual<typeof import("../core/users")>("../core/users")),
	loadProfiles: () => Promise.resolve([{ id: "user-1" }]),
}))
import { currentUserId, runWithUserContext } from "../core/users"
import { chatStore } from "./file-store"
import { fixtureSession, fixtureFollowUp } from "./file-test-support"
import { createPersistentChatRun, emitRunParts, finishRun, getChatRun, type ChatRun } from "./run-state"
import { followUpSeconds, requestFollowUp, collectFollowUpPlans } from "./follow-up.test-support"
import { cancelFollowUp, readFollowUp } from "./follow-up.test-support"
import { queueChatMessage } from "./message-queue"
import { updateQueueRecord } from "./queue-store"
import { fixtureQueueRecord } from "./file-test-support"
import { testTool } from "../tools/native-tool-test-support"

let sequence = 0,
	id: string,
	source: ChatRun
beforeEach(async () => {
	vi.useFakeTimers()
	vi.setSystemTime(10_000)
	id = `follow-up-${++sequence}`
	mocks.start.mockReset()
	fixtureSession(chatStore(), id)
	chatStore().appendMessage(id, "user", normalizeContent("Give me a moment."))
	source = await createPersistentChatRun(id)
	await emitRunParts(source, [{ type: "text", text: "Take your time." }])
	mocks.start.mockImplementation(async (body, runId) => {
		expect(currentUserId()).toBe(source.userId)
		const run = await createPersistentChatRun(body.sessionId, runId)
		await emitRunParts(run, [{ type: "text", text: "A later thought." }])
		void (await finishRun(run, "done"))
		return { run, completion: Promise.resolve() }
	})
})
afterEach(async () => {
	cancelFollowUp(chatStore().directory, id)
	const run = getChatRun(null, id)
	if (run?.status === "running") await finishRun(run, "cancelled")
	vi.useRealTimers()
})
function choose(seconds: unknown = 30, call = "first") {
	return requestFollowUp(id, source.assistantMessageId, call, seconds)
}
function row() {
	return readFollowUp(chatStore().directory, id)!
}
async function finish() {
	void (await finishRun(source, "done"))
	await collectFollowUpPlans()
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
	[-0, -0],
	[0.25, 0.25],
	["2.5", 2.5],
	[Number.MAX_VALUE, Number.MAX_VALUE],
])("normalizes seconds %s to %s", (input, expected) => {
	expect(followUpSeconds(input)).toBe(expected)
})
it("starts the countdown after the complete turn and pending jobs/result delivery, not emission", async () => {
	choose(0.5)
	const jobs = getToolJobStore()
	const job = jobs.create({
		name: "read_doc",
		args: { path: "proof.md" },
		callId: "work",
		owner: { userId: source.userId, sessionId: id, runId: source.id, workspace: "/tmp" },
		resources: [],
		dependencies: [],
	})
	vi.setSystemTime(20_000)
	await collectFollowUpPlans()
	expect(row().dueAt).toBeNull()
	void (await finishRun(source, "done"))
	await collectFollowUpPlans()
	expect(row().dueAt).toBeNull()
	vi.setSystemTime(25_000)
	jobs.finish(job.id, "succeeded", { ok: true, text: "Completed" })
	await collectFollowUpPlans()
	expect(row().dueAt).toBeNull()
	jobs.enqueueResume(job.id)
	jobs.markDelivered(job.id)
	const events = jobs.claimFailures(id, "continuation")
	expect(events).toHaveLength(1)
	await collectFollowUpPlans()
	expect(row().dueAt).toBeNull()
	jobs.ackFailures(
		events.map((event) => event.id),
		"continuation",
	)
	await collectFollowUpPlans()
	expect(row().dueAt).toBe(25_500)
	vi.setSystemTime(25_499)
	await collectFollowUpPlans()
	expect(mocks.start).not.toHaveBeenCalled()
	vi.setSystemTime(25_500)
	await collectFollowUpPlans()
	expect(mocks.start).toHaveBeenCalledOnce()
})
it("replaces the pending choice, ignores replayed invocations, and creates one new assistant response without a user", async () => {
	choose(60)
	choose(0, "latest")
	expect(choose(60)).toBe(60)
	expect(row().requests.at(-1)?.seconds).toBe(0)
	await finish()
	await collectFollowUpPlans()
	await collectFollowUpPlans()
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
it("allows another explicit follow-up from a follow-up generation", async () => {
	choose(0)
	mocks.start.mockImplementationOnce(async (body, runId) => {
		const run = await createPersistentChatRun(body.sessionId, runId)
		await emitRunParts(run, [{ type: "text", text: "Still thinking." }])
		requestFollowUp(id, run.assistantMessageId, "second-choice", 60)
		void (await finishRun(run, "done"))
		return { run, completion: Promise.resolve() }
	})
	await finish()
	expect(row().status).toBe("pending")
	await collectFollowUpPlans()
	expect(row().dueAt).toBe(70_000)
})
it("cancels when a reply is accepted into the queue even if it has not entered the transcript", async () => {
	choose(0)
	void (await finishRun(source, "done"))
	await queueChatMessage({ sessionId: id, requestId: `reply-${id}`, content: normalizeContent("I'm back.") })
	expect(row().status).toBe("cancelled")
	await collectFollowUpPlans()
	expect(mocks.start).not.toHaveBeenCalled()
})
it("accepts a queued reply while preserving damaged follow-up state for repair", async () => {
	choose(60)
	void (await finishRun(source, "done"))
	const original = row()
	chatStore().update(id, (chat) => {
		chat.state!.followUp = false
	})
	try {
		const accepted = await queueChatMessage({
			sessionId: id,
			requestId: `repair-${id}`,
			content: normalizeContent("I am back"),
		})
		expect(accepted.status).toBe("queued")
		expect(chatStore().read(id)?.state?.followUp).toBe(false)
	} finally {
		fixtureFollowUp(chatStore(), original)
	}
})
it("keeps a choice while the queue is still processing the input that started its source turn", async () => {
	const input = fixtureQueueRecord({
		request_id: `source-${id}`,
		session_id: id,
		content: JSON.stringify(normalizeContent("Give me a moment.")),
		options: "{}",
		status: "running",
		message_id: chatStore()
			.messages(id)
			.find((m) => m.role === "user")!.id,
		run_id: source.id,
		error: null,
		created_at: Date.now(),
	})
	choose(0)
	await collectFollowUpPlans()
	expect(row()).toMatchObject({ status: "pending", dueAt: null })
	expect(mocks.start).not.toHaveBeenCalled()
	void (await finishRun(source, "done"))
	expect(row().status).toBe("pending")
	updateQueueRecord(input.id, { status: "done" })
	await collectFollowUpPlans()
	expect(mocks.start).toHaveBeenCalledOnce()
})
it("a reply at the due instant wins before synchronous admission; runtime receipts do not cancel it", async () => {
	choose(1)
	await finish()
	chatStore().updateMessage(id, source.assistantMessageId, (m) => {
		m.reaction = "love"
	})
	expect(row().status).toBe("pending")
	vi.setSystemTime(11_000)
	chatStore().appendMessage(id, "user", normalizeContent("Actually, continue with this instead."))
	await collectFollowUpPlans()
	expect(mocks.start).not.toHaveBeenCalled()
})
it("keeps a scheduled follow-up when runtime receipts are attached to its completed source response", async () => {
	choose(60)
	await finish()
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
it.each(["cancelled", "error"] as const)("does not arm after a %s source turn", async (status) => {
	choose(0)
	void (await finishRun(source, status))
	await collectFollowUpPlans()
	expect(row().status).toBe("cancelled")
	expect(mocks.start).not.toHaveBeenCalled()
})
it.each(["revert", "replace", "archive", "delete", "edit"])(
	"invalidates a schedule on %s without resurrecting it",
	async (change) => {
		choose(60)
		await finish()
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
		await collectFollowUpPlans()
		expect(mocks.start).not.toHaveBeenCalled()
	},
)
it("waits for a busy chat, then uses its latest completed response as the continuation anchor", async () => {
	choose(0)
	void (await finishRun(source, "done"))
	const busy = await createPersistentChatRun(id)
	await emitRunParts(busy, [{ type: "text", text: "Another thought already in progress." }])
	await collectFollowUpPlans()
	expect(mocks.start).not.toHaveBeenCalled()
	void (await finishRun(busy, "done"))
	await collectFollowUpPlans()
	expect(mocks.start.mock.calls[0][0].newThoughtMessageId).toBe(busy.assistantMessageId)
})
it("reflects native cancellation in caller snapshots and keeps unarchiving from reviving it", async () => {
	choose(60)
	await finish()
	const chat = chatStore().read(id)!
	chat.metadata.archived_at = Date.now()
	chatStore().write(chat)
	expect(chat.state?.followUp).toMatchObject({ status: "cancelled" })
	chat.metadata.archived_at = null
	expect(() => chatStore().write(chat)).toThrow(/concurrently/)
	const fresh = chatStore().read(id)!
	fresh.metadata.archived_at = null
	chatStore().write(fresh)
	expect(row().status).toBe("cancelled")
})
it("recovers an unstarted durable claim using its original ID, but never resubmits a recorded or partially registered run", async () => {
	choose(0)
	void (await finishRun(source, "done"))
	fixtureFollowUp(chatStore(), { ...row(), status: "claimed", runId: "claimed-follow-up" })
	await collectFollowUpPlans()
	await collectFollowUpPlans()
	expect(mocks.start).toHaveBeenCalledOnce()
	expect(mocks.start.mock.calls[0][1]).toBe("claimed-follow-up")
	fixtureFollowUp(chatStore(), { ...row(), status: "claimed" })
	await collectFollowUpPlans()
	expect(mocks.start).toHaveBeenCalledOnce()
	fixtureFollowUp(chatStore(), { ...row(), status: "claimed", runId: "placeholder-only" })
	chatStore().appendMessage(id, "assistant", normalizeContent(""), { requestId: "run:placeholder-only" })
	await collectFollowUpPlans()
	expect(mocks.start).toHaveBeenCalledOnce()
})
it("persists an unarmed choice until normal source completion, handles huge delays without overflow or firing, and works without a browser", async () => {
	choose(Number.MAX_VALUE)
	await finish()
	expect(Number.isFinite(row().dueAt)).toBe(true)
	expect(await collectFollowUpPlans()).toBe(1000)
	// Reopen the native caller; durable policy and accepted work stay in Go.
	getToolJobStore().files.close()
	await vi.advanceTimersByTimeAsync(5000)
	await collectFollowUpPlans()
	expect(mocks.start).not.toHaveBeenCalled()
	fixtureFollowUp(chatStore(), { ...row(), dueAt: Date.now() })
	await collectFollowUpPlans()
	expect(mocks.start).toHaveBeenCalledOnce()
})
it("schedules and runs strictly within the owning account", async () => {
	choose(0)
	void (await finishRun(source, "done"))
	await runWithUserContext("other", async () => {
		await collectFollowUpPlans()
		expect(mocks.start).not.toHaveBeenCalled()
	})
	await collectFollowUpPlans()
	expect(mocks.start).toHaveBeenCalledOnce()
})
it.each(["missing", "damaged", "duplicate"])(
	"preserves a %s conversation while healthy follow-ups continue",
	async (failure) => {
		choose(0)
		void (await finishRun(source, "done"))
		const path = chatStore().path(id)
		const original = readFileSync(path)
		const duplicate = join(dirname(path), "archived", `${id}.md`)
		if (failure === "missing") renameSync(path, `${path}.retained`)
		else if (failure === "damaged") writeFileSync(path, "Damaged canonical conversation")
		else {
			mkdirSync(dirname(duplicate), { recursive: true })
			copyFileSync(path, duplicate)
			getToolJobStore().files.close()
		}
		const damaged = failure === "damaged" ? readFileSync(path) : null
		const errors = vi.spyOn(console, "error").mockImplementation(() => undefined)
		try {
			const healthy = `${id}-healthy`
			fixtureSession(chatStore(), healthy)
			chatStore().appendMessage(healthy, "user", normalizeContent("A moment"))
			const run = await createPersistentChatRun(healthy)
			await emitRunParts(run, [{ type: "text", text: "Take your time" }])
			requestFollowUp(healthy, run.assistantMessageId, "healthy", 0)
			void (await finishRun(run, "done"))
			await collectFollowUpPlans()
			expect(mocks.start, JSON.stringify(errors.mock.calls)).toHaveBeenCalledOnce()
			expect(mocks.start.mock.calls[0][0].sessionId).toBe(healthy)
			expect(errors).toHaveBeenCalledWith("Follow-up deferred", id, expect.any(String))
			if (damaged) expect(readFileSync(path)).toEqual(damaged)
		} finally {
			if (failure === "missing") renameSync(`${path}.retained`, path)
			else if (failure === "damaged") writeFileSync(path, original)
			else rmSync(duplicate)
			errors.mockRestore()
		}
		await collectFollowUpPlans()
		expect(mocks.start).toHaveBeenCalledTimes(2)
	},
)
it.each(["inner_thought", "autonomy", "worker"])("does not advertise or execute in %s sessions", (kind) => {
	chatStore().update(id, (chat) => {
		chat.metadata.meta.system =
			kind === "autonomy"
				? { kind, autonomyKind: "generic", ownerUserId: "user-1" }
				: kind === "worker"
					? { kind, jobId: "branch", ownerUserId: "user-1", profile: "chat" satisfies ToolPermissionProfileId }
					: { kind, ownerUserId: "clara" }
	})
	const exposure = createRunToolExposure({
		toolContext: { sessionId: id },
		mcpServers: [],
		mcpLease: {
			handles: () => [],
			states: () => [],
			ensureConnected: () => Promise.resolve(null),
			release: () => Promise.resolve(),
		},
	})
	expect(
		exposure.availableDefinitions!().some((t) => t.type === "function" && t.function.name === "chat_follow_up"),
	).toBe(false)
	expect(() => choose()).toThrow("normal")
})
it("accepts a native call with runtime source identity and confirms scheduling, not delivery", async () => {
	const ctx = { sessionId: id, messageId: source.assistantMessageId, invocationId: "native-test" }
	const followUp = testTool("chat_follow_up")
	await expect(followUp.execute({}, {})).rejects.toThrow("source response")
	expect(await followUp.execute({}, ctx)).toMatchObject({
		ok: true,
		text: "Follow-up scheduled: 30s after this turn finishes.",
		data: { seconds: 30, due_at: null },
	})
})
