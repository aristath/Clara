import { expect, it } from "vitest"
import { conversationRoutes } from "../../../../../test-conversation-api"
import { chatStore } from "$lib/server/chat/file-store"
import { fixtureSession } from "$lib/server/chat/file-test-support"
const { POST } = conversationRoutes("/api/sessions/[id]/compact")
it("rejects compaction now that context rolls over the original file", async () => {
	fixtureSession(chatStore(), "chat")
	await expect(POST({ params: { id: "chat" } } as unknown as Parameters<typeof POST>[0])).rejects.toThrow(
		/rolling window/,
	)
})
