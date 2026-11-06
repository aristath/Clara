import { conversationRoutes } from "../../../../../test-conversation-api"
import { afterEach, expect, it } from "vitest"
import { chatStore } from "$lib/server/chat/file-store"
import { fixtureSession, fixtureMessage } from "$lib/server/chat/file-test-support"
import { markSessionPrivate } from "$lib/server/chat/privacy"
import { runWithUserContext } from "$lib/server/core/users"
import { publicReplyToken, pendingReadTokens } from "$lib/server/chat/read-state"
import { getPublicChatSession, loadChatMessages } from "$lib/server/chat/sessions"
const { POST } = conversationRoutes("/api/sessions/[id]/read")

const id = "read-receipt-route"
function event(body: unknown, sessionId = id) {
	return {
		params: { id: sessionId },
		request: new Request(`http://test/api/sessions/${sessionId}/read`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		}),
	} as unknown as Parameters<typeof POST>[0]
}
afterEach(() => chatStore().delete(id))
function fixture() {
	const files = chatStore()
	fixtureSession(files, id)
	fixtureMessage(files, id, "assistant", "Unread response")
	const reply = files.messages(id)[0]
	return { files, receipt: { id: reply.id, token: publicReplyToken(reply)! } }
}
it("returns authoritative unread state and removes tokens after an acknowledged read", async () => {
	const { receipt } = fixture()
	expect(getPublicChatSession(id)?.unread).toBe(true)
	expect(loadChatMessages(id)[0]).toMatchObject({ read_token: receipt.token })
	const response = await POST(event({ messages: [receipt] }))
	expect(await response.json()).toMatchObject({ session: { unread: false }, read: [receipt] })
	expect(loadChatMessages(id)[0]).not.toHaveProperty("read_token")
})
it("does not clear a newer reply version using an old client's token", async () => {
	const { files, receipt } = fixture()
	files.updateMessage(id, receipt.id, (message) => {
		message.content = { version: 1, parts: [{ type: "text", text: "New public version" }] }
	})
	expect(await (await POST(event({ messages: [receipt] }))).json()).toMatchObject({
		session: { unread: true },
		read: [],
	})
	expect(pendingReadTokens(files.directory, id)).not.toEqual({})
})
it.each([
	{ messages: "wrong" },
	{ messages: [{ id: -1, token: "a".repeat(64) }] },
	{ messages: [{ id: 1, token: "invalid" }] },
	{ messages: [null] },
])("validates receipt inputs: %j", async (body) => {
	fixture()
	await expect(POST(event(body))).rejects.toMatchObject({ status: 400 })
})
it("protects locked, missing, foreign-profile, and internal chats", async () => {
	const { files, receipt } = fixture()
	await expect(
		runWithUserContext("other-read-user", () => POST(event({ messages: [receipt] }))),
	).rejects.toMatchObject({ status: 404 })
	await expect(POST(event({ messages: [] }, "missing-read-chat"))).rejects.toMatchObject({ status: 404 })
	files.update(id, (chat) => {
		chat.metadata.meta = {
			system: { kind: "worker", jobId: "job", ownerUserId: files.userId },
			listening_mode: "disabled",
		}
	})
	await expect(POST(event({ messages: [receipt] }))).rejects.toMatchObject({ status: 404 })
	files.update(id, (chat) => {
		chat.metadata.meta = {}
	})
	markSessionPrivate(id, "password")
	expect(getPublicChatSession(id)?.unread).toBe(false)
	await expect(POST(event({ messages: [receipt] }))).rejects.toMatchObject({ status: 423 })
})
