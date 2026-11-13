import { randomUUID } from "node:crypto"
import { expect, it } from "vitest"
import { normalizeContent } from "../../../../apps/clara-ui/src/browser/index.js"
import { chatStore } from "../chat/file-store"
import { currentUserId } from "../core/users"
import { callTestTool } from "./native-tool-test-support"
import type { ToolResult } from "./types"

it("posts and replays one trimmed native notification in the web Notifications conversation", async () => {
	const invocation = {
		callId: randomUUID(),
		owner: { userId: currentUserId(), runId: randomUUID(), workspace: process.cwd() },
	}
	const result = (await callTestTool(
		"notify_user",
		{ message: "  Bring an umbrella.  " },
		{ invocation },
	)) as ToolResult
	expect(result.ok).toBe(true)
	expect(result.data?.messageId).toBeTypeOf("number")
	expect(result.text).toContain("Notifications")
	expect(result.text).not.toContain("Telegram")
	const messages = chatStore().messages("system_notifications")
	expect(messages).toHaveLength(1)
	expect(messages[0].id).toBe(result.data?.messageId)
	expect(normalizeContent(messages[0].content).parts).toContainEqual({ type: "text", text: "Bring an umbrella." })
	expect(await callTestTool("notify_user", { message: "Do not publish again" }, { invocation })).toEqual(result)
	expect(chatStore().messages("system_notifications")).toEqual(messages)
})
