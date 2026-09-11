import { describe, expect, it } from "vitest"
import { messageHasContent, normalizeContent, textContent } from "./types"

describe("messageHasContent", () => {
	it("rejects empty text placeholders", () => {
		expect(messageHasContent(textContent(""))).toBe(false)
		expect(messageHasContent(normalizeContent({ parts: [{ type: "text", text: "  " }] }))).toBe(false)
	})

	it("keeps text and structured message parts", () => {
		expect(messageHasContent(textContent("answer"))).toBe(true)
		expect(
			messageHasContent(normalizeContent({ parts: [{ type: "tool_call", id: "call-1", name: "search" }] })),
		).toBe(true)
		expect(messageHasContent(normalizeContent({ parts: [{ type: "image", assetId: "asset-1" }] }))).toBe(true)
	})
})
