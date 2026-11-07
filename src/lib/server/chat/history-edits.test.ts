import { observeChatRun } from "./live-test-support"
import { replaceChatMessages } from "../../../server/test-conversation-api"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { afterEach, expect, it } from "vitest"
import { chatStore } from "./file-store"
import { createChatSession, appendChatMessage, listChatSessions } from "./sessions"
import { createPersistentChatRun, emitRunText, emitRunParts, finishRun, type ChatRun } from "./run-state"
import { queuedRecords, updateQueueRecord } from "./queue-store"
import { fixtureQueueRecord } from "./file-test-support"
import { deliverToolJob } from "./tool-job-delivery"
import { runWithUserContext, currentUserId } from "../core/users"
import { writeFileSync } from "node:fs"
import type { ToolJobMetadata } from "../tools/jobs/store"
const runs: ChatRun[] = []
afterEach(async () => {
	for (const run of runs.splice(0))
		if (run.status === "running")
			await runWithUserContext(run.userId, async () => await finishRun(run, "cancelled"))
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
		await replaceChatMessages(session.id, retained, last)
		const saved = chatStore().messages(session.id)
		expect(saved[0]).toEqual(retained[0])
		expect(saved[1].id).toBe(assistant.id)
		getToolJobStore()
		expect(saved[1].content.parts).toContainEqual({ type: "text", text: "A newer result" })
		await deliverToolJob({
			id: "review-job",
			name: "generate_image",
			callId: "call-image",
			status: "succeeded",
			owner: { userId: currentUserId(), sessionId: session.id, messageId: assistant.id, runId: "old-run" },
			updatedAt: 1,
		} as ToolJobMetadata)
		expect(chatStore().messages(session.id)[1].content.parts).toContainEqual(
			expect.objectContaining({ type: "tool_result", id: "call-image" }),
		)
	})
})
it("retains the matching prefix for older clients without message IDs", () =>
	runWithUserContext("history-legacy", async () => {
		const session = createChatSession("History")
		appendChatMessage(session.id, "user", "First")
		appendChatMessage(session.id, "assistant", "Answer")
		const previous = chatStore().messages(session.id)
		await replaceChatMessages(session.id, [
			{ role: "user", content: "First" },
			{ role: "user", content: "Changed" },
		])
		expect(chatStore().messages(session.id)[0]).toEqual(previous[0])
		expect(chatStore().messages(session.id)[1].id).toBeGreaterThan(previous[1].id)
	}))
it("rejects edits during a reply and keeps the streamed reply durable", () =>
	runWithUserContext("history-running", async () => {
		const session = createChatSession("History")
		appendChatMessage(session.id, "user", "Question")
		const run = await createPersistentChatRun(session.id)
		runs.push(run)
		const seen: string[] = []
		const observer = await observeChatRun(run, (event) => {
			if (event?.type === "text") seen.push(event.text)
		})
		await emitRunText(run, "Before edit")
		await emitRunParts(run, [])
		await expect(replaceChatMessages(session.id, [])).rejects.toThrow(/Stop the active reply/)
		await emitRunText(run, " After rejected edit")
		await finishRun(run, "done")
		await observer.flush()
		expect(chatStore().messages(session.id)[1].content.parts[0]).toEqual({ type: "text", text: seen.join("") })
	}))
it("rejects stale and foreign retained IDs without changing saved history", () =>
	runWithUserContext("history-conflict", async () => {
		const session = createChatSession("History")
		appendChatMessage(session.id, "user", "First")
		const before = chatStore().messages(session.id)
		appendChatMessage(session.id, "user", "From another client")
		const current = chatStore().read(session.id)
		await expect(replaceChatMessages(session.id, before, before.at(-1)!.id)).rejects.toThrow(/Conversation changed/)
		await expect(replaceChatMessages(session.id, [{ id: 9999, role: "user", content: "Foreign" }])).rejects.toThrow(
			/Retained messages changed/,
		)
		expect(chatStore().read(session.id)).toEqual(current)
	}))
it("invalidates pending sends while preserving unrelated metadata, retry receipts and a recovery cutoff", () =>
	runWithUserContext("history-queue", async () => {
		const session = createChatSession("History")
		appendChatMessage(session.id, "user", "First")
		const row = fixtureQueueRecord({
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
		await replaceChatMessages(session.id, [])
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
