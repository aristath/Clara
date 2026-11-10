import { afterEach, beforeEach, expect, it } from "vitest"
import { chatStore } from "$lib/server/chat/file-store"
import { fixtureSession } from "$lib/server/chat/file-test-support"
import { markSessionPrivate } from "$lib/server/chat/privacy"
import { runWithUserContext } from "$lib/server/core/users"
import { startChatCompaction, stopChatCompaction } from "$lib/server/chat/compaction-service"
import { conversationRoutes } from "../../../../../test-conversation-api"

const { POST } = conversationRoutes("/api/sessions/[id]/compaction")
const id = "open-backfill"
const event = (sessionId = id) => ({ params: { id: sessionId } }) as unknown as Parameters<typeof POST>[0]
beforeEach(startChatCompaction)
afterEach(async () => {
	await stopChatCompaction()
	chatStore().delete(id)
})
it("keeps opening an unlocked chat free of summary inference", async () => {
	fixtureSession(chatStore(), id)
	const result = await POST(event())
	expect(result.status).toBe(202)
	expect(result.headers.get("Cache-Control")).toBe("no-store")
	expect(await result.json()).toEqual({ queued: false })
})
it("reports when compaction is disabled", async () => {
	fixtureSession(chatStore(), id)
	await stopChatCompaction()
	expect(await (await POST(event())).json()).toEqual({ queued: false })
})
it("does not queue locked, missing, foreign-profile, or system-only chats", async () => {
	await expect(POST(event())).rejects.toMatchObject({ status: 404 })
	fixtureSession(chatStore(), id)
	markSessionPrivate(id, "password")
	await expect(POST(event())).rejects.toMatchObject({ status: 423 })
	await runWithUserContext("other-open-profile", () => expect(POST(event())).rejects.toMatchObject({ status: 404 }))
	await expect(POST(event("system_notifications"))).rejects.toMatchObject({ status: 404 })
})
