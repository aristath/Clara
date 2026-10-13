import { describe, expect, it, vi } from "vitest"

vi.mock("./context-diagnostics", () => ({ recordContextDiagnostic: vi.fn() }))
import type OpenAI from "openai"
import { serializeContent, textContent } from "$lib/types/chat"
import { createSessionsDb } from "../core/user-db"
import { activateContextSummary } from "./context-store"
import {
	backgroundCompactionDue,
	queueBackgroundContextCompaction,
	runBackgroundContextCompaction,
} from "./background-compaction"

function client(summary = "durable summary") {
	const create = vi.fn(() =>
		Promise.resolve(
			(async function* () {
				await Promise.resolve()
				yield { choices: [{ index: 0, delta: { content: summary } }] }
			})(),
		),
	)
	return {
		llm: { chat: { completions: { create } } } as unknown as OpenAI,
		create,
	}
}

function insertMessages(count: number) {
	const handle = createSessionsDb(":memory:")
	handle.stmts.insertSession.run("s1", "Chat", 1, 1, null)
	const ids = Array.from({ length: count }, (_, index) =>
		Number(
			handle.stmts.insertMessage.run(
				"s1",
				index % 2 === 0 ? "user" : "assistant",
				serializeContent(textContent(`message ${index + 1}`)),
				index + 1,
			).lastInsertRowid,
		),
	)
	return { handle, ids }
}

describe("background context compaction", () => {
	it("becomes due after ten finalized raw messages beyond the active snapshot", () => {
		const { handle, ids } = insertMessages(20)
		const first = activateContextSummary(
			{
				sessionId: "s1",
				expectedSnapshotId: null,
				content: "first batch",
				sourceMessageIds: ids.slice(0, 8),
				retainedMessageIds: ids.slice(8, 10),
				mode: "semantic",
				hierarchyLevel: 0,
			},
			handle.db,
		)

		expect(first.highWaterMessageId).toBe(ids[9])
		expect(backgroundCompactionDue("s1", handle.db)).toBe(true)
	})

	it("drops a stale background result instead of replacing a newer snapshot", async () => {
		const { handle, ids } = insertMessages(10)
		let winnerSnapshotId = 0
		const create = vi.fn(async () => {
			await Promise.resolve()
			const winner = activateContextSummary(
				{
					sessionId: "s1",
					expectedSnapshotId: null,
					content: "winner",
					sourceMessageIds: ids.slice(0, 8),
					retainedMessageIds: ids.slice(8),
					mode: "semantic",
				},
				handle.db,
			)
			winnerSnapshotId = winner.snapshotId
			return (async function* () {
				await Promise.resolve()
				yield { choices: [{ index: 0, delta: { content: "stale" } }] }
			})()
		})
		const result = await queueBackgroundContextCompaction(
			{
				sessionId: "s1",
				client: { chat: { completions: { create } } } as unknown as OpenAI,
				summaryModel: "summary-model",
				wireModel: "chat-model",
				contextWindow: 32_000,
				summaryMaxTokens: 2_000,
			},
			handle.db,
		)
		expect(result).toBeNull()
		expect(
			handle.db.prepare(`SELECT active_snapshot_id FROM session_context_state WHERE session_id = 's1'`).get(),
		).toEqual({ active_snapshot_id: winnerSnapshotId })
	})

	it("does nothing before the ten-message interval", async () => {
		const { handle } = insertMessages(9)
		const { llm, create } = client()

		await expect(
			runBackgroundContextCompaction(
				{
					sessionId: "s1",
					client: llm,
					summaryModel: "summary-model",
					wireModel: "chat-model",
					contextWindow: 32_000,
					summaryMaxTokens: 2_000,
				},
				handle.db,
			),
		).resolves.toBeNull()
		expect(create).not.toHaveBeenCalled()
	})

	it("persists a new active summary without deleting any raw message", async () => {
		const { handle, ids } = insertMessages(10)
		const { llm } = client()

		const committed = await runBackgroundContextCompaction(
			{
				sessionId: "s1",
				client: llm,
				summaryModel: "summary-model",
				wireModel: "chat-model",
				contextWindow: 32_000,
				summaryMaxTokens: 2_000,
			},
			handle.db,
		)

		expect(committed).toMatchObject({ sourceMessageIds: ids.slice(0, 8) })
		expect(handle.db.prepare(`SELECT id FROM messages WHERE kind = 'raw' ORDER BY id`).all()).toEqual(
			ids.map((id) => ({ id })),
		)
		expect(handle.db.prepare(`SELECT model FROM message_summaries`).get()).toEqual({ model: "summary-model" })
		expect(backgroundCompactionDue("s1", handle.db)).toBe(false)
	})

	it("deduplicates concurrent work for the same session", async () => {
		const { handle } = insertMessages(10)
		let release!: () => void
		const create = vi.fn(async () => {
			await new Promise<void>((resolve) => (release = resolve))
			return (async function* () {
				await Promise.resolve()
				yield { choices: [{ index: 0, delta: { content: "summary" } }] }
			})()
		})
		const llm = { chat: { completions: { create } } } as unknown as OpenAI
		const input = {
			sessionId: "s1",
			client: llm,
			summaryModel: "summary-model",
			wireModel: "chat-model",
			contextWindow: 32_000,
			summaryMaxTokens: 2_000,
		}

		const first = queueBackgroundContextCompaction(input, handle.db)
		const duplicate = queueBackgroundContextCompaction(input, handle.db)

		expect(duplicate).toBe(first)
		await vi.waitFor(() => expect(create).toHaveBeenCalledOnce())
		release()
		await first
	})

	it("contains a failed background attempt and allows the next message to retry", async () => {
		const { handle } = insertMessages(10)
		const input = {
			sessionId: "s1",
			client: client().llm,
			summaryModel: "summary-model",
			wireModel: "chat-model",
			contextWindow: 32_000,
			summaryMaxTokens: 2_000,
		}

		await expect(queueBackgroundContextCompaction({ ...input, messageInterval: 0 }, handle.db)).resolves.toBeNull()
		const retried = await queueBackgroundContextCompaction(input, handle.db)
		expect(Array.isArray(retried?.sourceMessageIds)).toBe(true)
	})
})
