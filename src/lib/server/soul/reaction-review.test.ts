import { expect, it } from "vitest"
import { normalizeContent } from "@clara/shared"
import { chatStore } from "../chat/file-store"
import { fixtureSession } from "../chat/file-test-support"
import { prepareReactionReview } from "./reactions"

it("preserves the exact serialized review rows supplied to model prompts", async () => {
	const files = chatStore()
	fixtureSession(files, "review")
	const chat = files.read("review")!
	for (let id = 1; id <= 100; id++)
		chat.messages.push({
			id,
			session_id: "review",
			role: "assistant",
			content: normalizeContent(`Reaction ${id} α😀`),
			created_at: 1700000000000 + id * 1000,
			state: "final",
			finalized_at: 1700000000000,
			reaction: "heart",
			reaction_created_at: 1700000000000 + id * 1000,
			reaction_processed: false,
		})
	files.write(chat)
	const expected = files
		.list()
		.flatMap((chat) =>
			chat.messages
				.filter((m) => m.reaction && !m.reaction_processed)
				.map((m) => ({
					user_id: files.userId,
					message_id: m.id,
					type: m.reaction,
					message_content: JSON.stringify(m.content),
					context_window: chat.messages
						.filter((c) => c.id >= m.id - 5 && c.id <= m.id + 5)
						.map((c) => ({ role: c.role, content: JSON.stringify(c.content) })),
					created_at: m.reaction_created_at ?? m.created_at,
				})),
		)
		.sort((a, b) => b.created_at - a.created_at)
		.map(({ created_at: _, ...row }) => row)
	expect(JSON.stringify((await prepareReactionReview()).reactions)).toBe(JSON.stringify(expected))
})
