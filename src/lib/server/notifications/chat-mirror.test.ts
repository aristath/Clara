import { describe, expect, it } from "vitest"
import { formatToolCallTrace } from "@clara/shared"
import { chatCompletionNotification } from "./chat-mirror"

describe("chat completion notifications", () => {
	it("creates a routed notification from final user-visible prose", () => {
		expect(
			chatCompletionNotification(
				{
					id: "run-1",
					sessionId: "session-1",
					assistantContent: `${formatToolCallTrace("run_shell", { cmd: "true" })}\n**Finished**`,
				},
				"done",
				undefined,
				"Project",
			),
		).toMatchObject({
			dedupeKey: "chat:run-1:done",
			kind: "chat",
			title: "Project",
			body: "**Finished**",
			destination: "CHAT",
			entityId: "session-1",
		})
	})

	it("ignores non-terminal or tool-only turns and surfaces errors", () => {
		const run = { id: "run-2", sessionId: "session-2", assistantContent: formatToolCallTrace("tool", {}) }
		expect(chatCompletionNotification(run, "running", undefined, "General")).toBeNull()
		expect(chatCompletionNotification(run, "done", undefined, "General")).toBeNull()
		expect(chatCompletionNotification(run, "error", "model offline", "General")).toMatchObject({
			kind: "problem",
			title: "Clara needs attention",
			body: "Clara could not finish: model offline",
		})
	})

	it("does not put private chat content in phone notifications", () => {
		const notification = chatCompletionNotification(
			{ id: "run-private", sessionId: "private", assistantContent: "The confidential answer" },
			"done",
			undefined,
			"Confidential title",
			true,
		)
		expect(notification).toMatchObject({ title: "Private chat", body: "Clara finished a private chat." })
		expect(JSON.stringify(notification)).not.toContain("confidential")
	})
})
