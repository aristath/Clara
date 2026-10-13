import { describe, expect, it } from "vitest"
import { fixtureSession, fixtureMessage, fixtureSessionChange, testChatFiles } from "./file-test-support"
import { searchPreviousChats, searchableMessageText } from "./search"
import type { Settings } from "$lib/types/settings"

describe("Markdown conversation recall", () => {
	it("searches archived conversations, reasoning and complete tool arguments/results directly", async () => {
		const files = testChatFiles()
		fixtureSession(files, "old", "Old chat")
		fixtureSessionChange(files, "old", { archived_at: 2 })
		fixtureMessage(files, "old", "assistant", {
			version: 1,
			parts: [
				{ type: "text", text: "<think>Recall the Naxos booking</think>Done" },
				{ type: "tool_call", id: "c", name: "book", args: { hotel: "Naxos" } },
				{ type: "tool_result", id: "c", name: "book", result: "Confirmation: ferry42" },
			],
		})
		expect(await searchPreviousChats({} as Settings, "ferry42", { files })).toMatchObject([{ sessionId: "old" }])
		expect(await searchPreviousChats({} as Settings, "Naxos", { files })).toHaveLength(1)
		expect(searchableMessageText(files.messages("old")[0].content)).toContain("Naxos booking")
	})
	it("excludes private chats and unfinished responses", async () => {
		const files = testChatFiles()
		fixtureSession(files, "private")
		fixtureSessionChange(files, "private", { meta: { privacy: { private: true } } })
		fixtureMessage(files, "private", "user", "secret ferry42")
		fixtureSession(files, "stream")
		fixtureMessage(files, "stream", "assistant", "ferry42", 1, "streaming")
		expect(await searchPreviousChats({} as Settings, "ferry42", { files })).toEqual([])
	})
})
