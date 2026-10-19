import { afterEach, expect, it, vi } from "vitest"
import { chatStore } from "$lib/server/chat/file-store"
import { fixtureSession } from "$lib/server/chat/file-test-support"
import { markSessionPrivate } from "$lib/server/chat/privacy"
import { runWithUserContext } from "$lib/server/core/users"
import { queueChatCompaction } from "$lib/server/chat/compaction-service"
import { POST } from "./route"
vi.mock("$lib/server/chat/compaction-service", () => ({ queueChatCompaction: vi.fn(() => true) }))
const id = "open-backfill"
const event = (sessionId = id) => ({ params: { id: sessionId } }) as unknown as Parameters<typeof POST>[0]
afterEach(() => {
	chatStore().delete(id)
	vi.clearAllMocks()
})
it("queues the unlocked chat without waiting for inference", async () => {
	fixtureSession(chatStore(), id)
	const result = await POST(event())
	expect(result.status).toBe(202)
	expect(await result.json()).toEqual({ queued: true })
	expect(queueChatCompaction).toHaveBeenCalledExactlyOnceWith(chatStore(), id)
})
it("reports when compaction is disabled", async () => {
	fixtureSession(chatStore(), id)
	vi.mocked(queueChatCompaction).mockReturnValueOnce(false)
	expect(await (await POST(event())).json()).toEqual({ queued: false })
})
it("does not queue locked, missing, foreign-profile, or system-only chats", () => {
	expect(() => POST(event())).toThrow(expect.objectContaining({ status: 404 }))
	fixtureSession(chatStore(), id)
	markSessionPrivate(id, "password")
	expect(() => POST(event())).toThrow(expect.objectContaining({ status: 423 }))
	runWithUserContext("other-open-profile", () =>
		expect(() => POST(event())).toThrow(expect.objectContaining({ status: 404 })),
	)
	expect(() => POST(event("system_notifications"))).toThrow(expect.objectContaining({ status: 404 }))
	expect(queueChatCompaction).not.toHaveBeenCalled()
})
