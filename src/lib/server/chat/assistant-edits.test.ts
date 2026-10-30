import { readFileSync } from "node:fs"
import { expect, it } from "vitest"
import { runWithUserContext } from "../core/users"
import { chatStore, FileChatStore } from "./file-store"
import { appendChatMessage, createChatSession, editAssistantMessage } from "./sessions"
import { createPersistentChatRun, finishRun } from "./run-state"
import { resolveRunMessages } from "./context"
import { toPlanningWireMessages } from "./messages"
import { createQueueRecord, queuedRecords } from "./queue-store"

it("corrects reasoning and prose durably, preserving later turns, metadata, tool/media parts and pending work", () =>
	runWithUserContext("assistant-corrections", () => {
		const session = createChatSession("Corrections")
		appendChatMessage(session.id, "user", "What happened?")
		const originalText = "<think>Wrong assumption</think>I saved the file."
		const assistant = appendChatMessage(session.id, "assistant", {
			version: 2,
			parts: [
				{ type: "text", text: originalText },
				{ type: "tool_call", id: "call", name: "read_file", args: "{}" },
				{ type: "tool_result", id: "call", name: "read_file", result: "actual tool result" },
				{ type: "text", text: "More invented details" },
			],
		})!
		appendChatMessage(session.id, "user", "Please continue")
		const store = chatStore()
		store.updateMessage(session.id, assistant.id, (message) => {
			message.reaction = "heart"
			message.reaction_created_at = 123000
			message.request_id = "original-receipt"
		})
		store.update(session.id, (chat) => {
			chat.metadata.meta.goal = { id: "keep-goal", status: "active" }
		})
		const queue = createQueueRecord({
			request_id: "keep-send",
			session_id: session.id,
			content: '"next"',
			options: "{}",
			status: "queued",
			message_id: null,
			run_id: null,
			error: null,
			created_at: 1,
		})
		const before = store.messages(session.id)
		expect(
			runWithUserContext("other-user", () =>
				editAssistantMessage(session.id, assistant.id, [
					{ partIndex: 0, expectedText: originalText, text: "foreign edit" },
				]),
			),
		).toBe(false)
		// A background attachment that arrived after opening the editor must survive the correction.
		store.updateMessage(session.id, assistant.id, (message) => {
			message.content.parts.push({ type: "video", assetId: "video", filename: "clip.mp4", mimeType: "video/mp4" })
		})
		const corrected = "<think>Corrected assumption</think>I have not saved the file."
		expect(
			editAssistantMessage(session.id, assistant.id, [
				{ partIndex: 0, expectedText: originalText, text: corrected },
				{ partIndex: 3, expectedText: "More invented details", text: "" },
			]),
		).toBe(true)
		const rows = new FileChatStore(store.directory, "assistant-corrections", false).messages(session.id)
		expect(rows.map((row) => row.id)).toEqual(before.map((row) => row.id))
		expect(rows[0]).toEqual(before[0])
		expect(rows[2]).toEqual(before[2])
		expect(rows[1]).toMatchObject({
			id: assistant.id,
			created_at: before[1].created_at,
			finalized_at: before[1].finalized_at,
			reaction: "heart",
			reaction_created_at: 123000,
			request_id: "original-receipt",
		})
		expect(rows[1].content.parts.slice(1, 3)).toEqual(before[1].content.parts.slice(1, 3))
		expect(rows[1].content.parts.at(-1)).toMatchObject({ type: "video", assetId: "video" })
		expect(store.read(session.id)?.metadata.meta.goal).toEqual({ id: "keep-goal", status: "active" })
		expect(queuedRecords().find((row) => row.id === queue.id)).toMatchObject({ status: "queued" })
		const archive = readFileSync(store.path(session.id), "utf8")
		expect(archive).toContain("Corrected assumption")
		expect(archive).not.toContain("Wrong assumption")
		// The next request rebuilds from the corrected file; archived thinking stays out of the model projection.
		const wire = resolveRunMessages([], session.id).flatMap((message) =>
			toPlanningWireMessages(message, { sessionId: session.id }),
		)
		const projection = JSON.stringify(wire)
		expect(projection).toContain("I have not saved the file.")
		expect(projection).not.toContain("I saved the file.")
		expect(projection).not.toContain("More invented details")
		expect(projection).not.toContain("assumption")
	}))

it("rejects stale corrections atomically and leaves every part unchanged", () =>
	runWithUserContext("assistant-stale", () => {
		const session = createChatSession("Stale")
		const assistant = appendChatMessage(session.id, "assistant", {
			version: 1,
			parts: [
				{ type: "text", text: "first" },
				{ type: "text", text: "newer second" },
			],
		})!
		const before = chatStore().read(session.id)
		expect(() =>
			editAssistantMessage(session.id, assistant.id, [
				{ partIndex: 0, expectedText: "first", text: "changed first" },
				{ partIndex: 1, expectedText: "old second", text: "changed second" },
			]),
		).toThrow(/Response changed/)
		expect(chatStore().read(session.id)).toEqual(before)
	}))

it("rejects corrections while the conversation is running", () =>
	runWithUserContext("assistant-running", () => {
		const session = createChatSession("Running")
		const assistant = appendChatMessage(session.id, "assistant", "completed")!
		const run = createPersistentChatRun(session.id)
		try {
			expect(() =>
				editAssistantMessage(session.id, assistant.id, [
					{ partIndex: 0, expectedText: "completed", text: "correction" },
				]),
			).toThrow(/Stop the active reply/)
		} finally {
			finishRun(run, "cancelled")
		}
	}))
