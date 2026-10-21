import { getToolJobStore } from "../tools/jobs/runtime-store"
import { afterEach, expect, it } from "vitest"
import { chatStore } from "./file-store"
import { createChatSession, appendChatMessage, replaceChatMessages, listChatSessions } from "./sessions"
import {
	createPersistentChatRun,
	emitRunText,
	emitRunParts,
	finishRun,
	subscribeChatRun,
	type ChatRun,
} from "./run-state"
import { createQueueRecord, queuedRecords, updateQueueRecord } from "./queue-store"
import { deliverToolJob } from "./tool-job-delivery"
import { runWithUserContext, currentUserId } from "../core/users"
import { writeFileSync } from "node:fs"
import { relatedMemories } from "./related-memories"
import type { ToolJobMetadata } from "../tools/jobs/store"
const runs: ChatRun[] = []
afterEach(() => {
	for (const run of runs.splice(0))
		if (run.status === "running") runWithUserContext(run.userId, () => finishRun(run, "cancelled"))
})

it("preserves retained message identity, chronology, reactions, receipts and later background results", async () => {
	await runWithUserContext("history-identities", async () => {
		const session = createChatSession("History")
		const user = appendChatMessage(session.id, "user", "Generate a panel")!
		const assistant = appendChatMessage(session.id, "assistant", "Rendering")!
		chatStore().updateMessage(session.id, user.id, (m) => {
			m.reaction = "heart"
			m.request_id = "receipt"
		})
		const retained = chatStore().messages(session.id)
		appendChatMessage(session.id, "user", "Later question")
		// The background job updated the retained message after the editing client read it.
		chatStore().updateMessage(session.id, assistant.id, (m) => {
			m.content.parts.push({ type: "text", text: "A newer result" })
		})
		const last = chatStore().messages(session.id).at(-1)!.id
		replaceChatMessages(session.id, retained, last)
		const saved = chatStore().messages(session.id)
		expect(saved[0]).toEqual(retained[0])
		expect(saved[1].id).toBe(assistant.id)
		getToolJobStore()
		expect(saved[1].content.parts).toContainEqual({ type: "text", text: "A newer result" })
		await deliverToolJob({
			id: "review-job",
			name: "generate_image",
			callId: "call-image",
			mode: "async",
			status: "succeeded",
			owner: { userId: currentUserId(), sessionId: session.id, messageId: assistant.id, runId: "old-run" },
			updatedAt: 1,
		} as ToolJobMetadata)
		expect(chatStore().messages(session.id)[1].content.parts).toContainEqual(
			expect.objectContaining({ type: "tool_result", id: "job-result:review-job" }),
		)
	})
})
it("drops recalled memories attached to the selected message and its discarded tail", () =>
	runWithUserContext("history-revert-recall", () => {
		const session = createChatSession("History")
		for (const [role, text] of [
			["user", "Keep"],
			["assistant", "Earlier answer"],
			["user", "Revert this"],
			["assistant", "Discarded answer"],
		] as const)
			appendChatMessage(session.id, role, text)
		const before = chatStore().messages(session.id)
		chatStore().update(session.id, (chat) => {
			for (const [id, association] of Object.entries(relatedMemories(chat))) {
				association.status = "complete"
				association.items = [{ id: `memory-${id}`, score: 0.9 }]
			}
		})
		replaceChatMessages(session.id, before.slice(0, 2), before.at(-1)!.id)
		const saved = chatStore().read(session.id)!
		expect(saved.messages).toEqual(before.slice(0, 2))
		expect(Object.keys(relatedMemories(saved))).toEqual(before.slice(0, 2).map((message) => String(message.id)))
		expect(Object.values(relatedMemories(saved)).map((association) => association.items)).toEqual(
			before.slice(0, 2).map((message) => [{ id: `memory-${message.id}`, score: 0.9 }]),
		)
	}))
it("retains the matching prefix for older clients without message IDs", () =>
	runWithUserContext("history-legacy", () => {
		const session = createChatSession("History")
		appendChatMessage(session.id, "user", "First")
		appendChatMessage(session.id, "assistant", "Answer")
		const previous = chatStore().messages(session.id)
		replaceChatMessages(session.id, [
			{ role: "user", content: "First" },
			{ role: "user", content: "Changed" },
		])
		expect(chatStore().messages(session.id)[0]).toEqual(previous[0])
		expect(chatStore().messages(session.id)[1].id).toBeGreaterThan(previous[1].id)
	}))
it("rejects edits during a reply and keeps the streamed reply durable", () =>
	runWithUserContext("history-running", () => {
		const session = createChatSession("History")
		appendChatMessage(session.id, "user", "Question")
		const run = createPersistentChatRun(session.id)
		runs.push(run)
		const seen: string[] = []
		subscribeChatRun(run, (event) => {
			if (event?.type === "text") seen.push(event.text)
		})
		emitRunText(run, "Before edit")
		emitRunParts(run, [])
		expect(() => replaceChatMessages(session.id, [])).toThrow(/Stop the active reply/)
		emitRunText(run, " After rejected edit")
		finishRun(run, "done")
		expect(chatStore().messages(session.id)[1].content.parts[0]).toEqual({ type: "text", text: seen.join("") })
	}))
it("rejects stale and foreign retained IDs without changing saved history", () =>
	runWithUserContext("history-conflict", () => {
		const session = createChatSession("History")
		appendChatMessage(session.id, "user", "First")
		const before = chatStore().messages(session.id)
		appendChatMessage(session.id, "user", "From another client")
		const current = chatStore().read(session.id)
		expect(() => replaceChatMessages(session.id, before, before.at(-1)!.id)).toThrow(/Conversation changed/)
		expect(() => replaceChatMessages(session.id, [{ id: 9999, role: "user", content: "Foreign" }])).toThrow(
			/Retained messages changed/,
		)
		expect(chatStore().read(session.id)).toEqual(current)
	}))
it("invalidates pending sends while preserving unrelated metadata, retry receipts and a recovery cutoff", () =>
	runWithUserContext("history-queue", () => {
		const session = createChatSession("History")
		appendChatMessage(session.id, "user", "First")
		const row = createQueueRecord({
			request_id: "old-send",
			session_id: session.id,
			content: '"Old next step"',
			options: "{}",
			status: "queued",
			message_id: null,
			run_id: null,
			error: null,
			created_at: 1,
		})
		chatStore().update(session.id, (chat) => {
			chat.metadata.meta.custom_note = "preserved"
		})
		replaceChatMessages(session.id, [])
		expect(queuedRecords().find((r) => r.id === row.id)).toMatchObject({ status: "done", request_id: "old-send" })
		expect(chatStore().read(session.id)?.metadata.meta).toEqual({
			custom_note: "preserved",
			history_queue_cutoff: row.id,
		})
		// Simulate a crash before queue cleanup, leaving a durable invalidation in the transcript.
		updateQueueRecord(row.id, { status: "queued" })
		expect(chatStore().read(session.id)?.metadata.meta.history_queue_cutoff).toBe(row.id)
	}))
it("lists healthy chats and a visible repair error without overwriting a damaged file", () =>
	runWithUserContext("history-damaged", () => {
		const healthy = createChatSession("Healthy"),
			damaged = createChatSession("Damaged")
		const path = chatStore().path(damaged.id)
		writeFileSync(path, "incomplete manual edit")
		expect(listChatSessions(false)).toContainEqual(expect.objectContaining({ id: healthy.id, name: "Healthy" }))
		expect(listChatSessions(false)).toContainEqual(
			expect.objectContaining({
				id: damaged.id,
				history_error: expect.stringContaining("needs repair") as unknown,
			}),
		)
		expect(() => chatStore().messages(damaged.id)).toThrow(/needs repair/)
	}))
