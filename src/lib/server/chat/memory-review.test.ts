import { describe, expect, it } from "vitest"
import { createSessionsDb } from "../core/user-db"
import { listChatMemoryReviewCandidates, markChatMemoryReviewed } from "./memory-review"
import { serializeContent, textContent } from "$lib/types/chat"

describe("chat memory review candidates", () => {
	it("does not turn the system notification log into memory", () => {
		const { stmts } = createSessionsDb(":memory:")
		const now = 10_000_000
		stmts.insertSession.run("system_notifications", "system_notifications", 1, 1, null)
		stmts.insertMessage.run(
			"system_notifications",
			"assistant",
			serializeContent(textContent("A notification Clara already sent.")),
			now - 3_600_000,
		)

		expect(listChatMemoryReviewCandidates({ stmts, now, olderThanMinutes: 45 })).toEqual([])
	})
	it("returns bounded unreviewed chat windows older than the cutoff, including archived sessions", () => {
		const { stmts } = createSessionsDb(":memory:")
		const now = 10_000_000
		stmts.insertSession.run("s1", "Living Room", now - 10_000, now - 10_000, null)
		stmts.updateSessionArchive.run(now - 5_000, now - 5_000, "s1")
		stmts.insertMessage.run(
			"s1",
			"user",
			serializeContent(textContent("I like the glow of yellow curtains but not for my living room.")),
			now - 3_600_000,
		)
		stmts.insertMessage.run(
			"s1",
			"assistant",
			serializeContent(textContent("Warm indirect lighting may preserve the mood without yellow fabric.")),
			now - 3_599_000,
		)
		stmts.insertMessage.run(
			"s1",
			"user",
			serializeContent(textContent("This new message is too recent to review.")),
			now - 60_000,
		)

		const candidates = listChatMemoryReviewCandidates({
			stmts,
			now,
			olderThanMinutes: 45,
			windowMessages: 10,
		})

		expect(candidates).toHaveLength(1)
		expect(candidates[0]).toMatchObject({
			session_id: "s1",
			session_name: "Living Room",
			from_message_id: 1,
			through_message_id: 2,
			message_count: 2,
		})
		expect(candidates[0].transcript).toContain("yellow curtains")
		expect(candidates[0].transcript).not.toContain("too recent")
	})

	it("advances the review cursor without moving it backwards", () => {
		const { stmts } = createSessionsDb(":memory:")
		const now = 10_000_000
		stmts.insertSession.run("s1", "Kitchen", now, now, null)
		stmts.insertMessage.run("s1", "user", serializeContent(textContent("First old preference.")), now - 3_600_000)
		stmts.insertMessage.run("s1", "user", serializeContent(textContent("Second old preference.")), now - 3_500_000)

		markChatMemoryReviewed("s1", 2, { stmts, now })
		markChatMemoryReviewed("s1", 1, { stmts, now: now + 1 })

		const candidates = listChatMemoryReviewCandidates({ stmts, now, olderThanMinutes: 45 })
		expect(candidates).toEqual([])
	})
})
