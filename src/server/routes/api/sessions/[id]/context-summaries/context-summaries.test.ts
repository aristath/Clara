import { expect, it, vi } from "vitest"
vi.mock("$lib/server/chat/sessions", () => ({ requireUnlockedChatSession: () => ({ id: "chat" }) }))
import { GET } from "./route"
it("has no generated summary handles in rolling context", async () => {
	const response = await GET({ params: { id: "chat" } } as unknown as Parameters<typeof GET>[0])
	expect(await response.json()).toEqual([])
})
