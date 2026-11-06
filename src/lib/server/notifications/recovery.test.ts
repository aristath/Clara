import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { FileChatStore } from "../chat/file-store"
import { postUserNotification } from "./system-channel"
import { GoTransportError } from "../core/go-engine"
import { restartTestCoreOwner } from "../../../server/test-core-owner"
const native = vi.hoisted(() => ({ root: "", command: "", phase: "" }))
vi.mock("../chat/conversation-engine.ts", async (original) => {
	const actual = await original<typeof import("../chat/conversation-engine.ts")>()
	const query = <T>(input: Record<string, unknown>): T => {
		const selected = input.action === "notification" && input.command === native.command
		if (selected) native.command = ""
		if (selected && native.phase === "before")
			throw new GoTransportError("Notification publication interrupted", true)
		const value = actual.conversationQuery<T>(input)
		if (selected) throw new GoTransportError("Notification publication reply lost", true)
		return value
	}
	return { ...actual, conversationQuery: Object.assign(query, { async: actual.conversationQuery.async }) }
})
beforeAll(() => {
	native.root = mkdtempSync(join(tmpdir(), "notification-recovery-"))
})
afterAll(() => rmSync(native.root, { recursive: true, force: true }))
function fault(command: string, phase: string) {
	Object.assign(native, { command, phase })
}

function files() {
	const root = mkdtempSync(join(native.root, "profile-"))
	return { files: new FileChatStore(join(root, "chats"), "notification-test", false) }
}
for (const phase of ["before", "after"]) {
	it(`retains one notification and its unread receipt after publication interruption ${phase} its reply`, async () => {
		const context = files()
		fault("post", phase)
		const receipt = postUserNotification({ message: "A durable notice" }, context.files)
		await restartTestCoreOwner()
		expect(context.files.messages("system_notifications").map((m) => m.id)).toEqual([receipt.messageId])
		expect(readFileSync(context.files.path("system_notifications"), "utf8")).toContain("clara:read-pending")
	})
}
