import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { runChatMemoryReviewCommand } from "../../../../scripts/chat-memory-review.mjs"

const tempRoots: string[] = []

afterEach(() => {
	for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe("chat-memory-review script command", () => {
	it("runs under plain node without app alias resolution", () => {
		const home = mkdtempSync(join(tmpdir(), "clara-memory-review-home-"))
		tempRoots.push(home)
		const output = execFileSync(
			process.execPath,
			[resolve("scripts/chat-memory-review.mjs"), "list", "--limit", "1"],
			{
				cwd: resolve("."),
				env: { ...process.env, HOME: home, CLARA_DEFAULT_USER: "user-1" },
				encoding: "utf8",
			},
		)

		expect(JSON.parse(output)).toEqual([])
	})

	it("lists review windows as formatted JSON", () => {
		const listChatMemoryReviewCandidates = vi.fn(() => [
			{
				session_id: "s1",
				session_name: "Session",
				from_message_id: 1,
				through_message_id: 3,
				message_count: 3,
				transcript: "hello",
			},
		])

		const output = runChatMemoryReviewCommand(
			"list",
			["--limit", "4", "--window-messages", "16", "--older-than-minutes", "45"],
			"",
			{ listChatMemoryReviewCandidates, listUserIds: () => ["user-1"] },
		)

		expect(JSON.parse(output)).toEqual([
			{
				user_id: "user-1",
				session_id: "s1",
				session_name: "Session",
				from_message_id: 1,
				through_message_id: 3,
				message_count: 3,
				transcript: "hello",
			},
		])
		expect(listChatMemoryReviewCandidates).toHaveBeenCalledWith({
			limit: 4,
			windowMessages: 16,
			olderThanMinutes: 45,
		})
	})

	it("marks a review window from JSON stdin", () => {
		const markChatMemoryReviewed = vi.fn()

		const output = runChatMemoryReviewCommand(
			"mark",
			[],
			'{"user_id":"user-1","session_id":"s1","through_message_id":42}',
			{
				markChatMemoryReviewed,
			},
		)

		expect(JSON.parse(output)).toEqual({
			ok: true,
			user_id: "user-1",
			session_id: "s1",
			through_message_id: 42,
		})
		expect(markChatMemoryReviewed).toHaveBeenCalledWith("s1", 42)
	})
})
