import { expect, it, vi } from "vitest"
vi.mock("$lib/server/chat/sessions", () => ({ requireUnlockedChatSession: () => ({ id: "chat" }) }))
import { POST } from "./route"
it("rejects compaction now that context rolls over the original file", () => {
	expect(() => POST({ params: { id: "chat" } } as unknown as Parameters<typeof POST>[0])).toThrow(/rolling window/)
})
