import { expect, it } from "vitest"
import { conversationRoutes } from "../../../../../test-conversation-api"
import { chatStore } from "$lib/server/chat/file-store"
import { fixtureSession } from "$lib/server/chat/file-test-support"
const { GET } = conversationRoutes("/api/sessions/[id]/context-summaries")
it("has no generated summary handles in rolling context", async () => {
	fixtureSession(chatStore(), "chat")
	const response = await GET({ params: { id: "chat" } } as unknown as Parameters<typeof GET>[0])
	expect(await response.json()).toEqual([])
})
