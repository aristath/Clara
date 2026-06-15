import { describe, it, expect } from "vitest"
import { extractDelta } from "./delta"

describe("extractDelta", () => {
	it("reads plain content", () => {
		expect(extractDelta({ content: "hello" })).toEqual({ content: "hello", reasoning: "" })
	})

	it("reads reasoning from reasoning_content", () => {
		expect(extractDelta({ reasoning_content: "thinking…" })).toEqual({ content: "", reasoning: "thinking…" })
	})

	it("falls back to the thinking field when reasoning_content is absent", () => {
		expect(extractDelta({ thinking: "hmm" }).reasoning).toBe("hmm")
	})

	it("does not double-count when both reasoning fields are present", () => {
		expect(extractDelta({ reasoning_content: "a", thinking: "a" }).reasoning).toBe("a")
	})

	it("returns empty strings for an empty or shapeless delta", () => {
		expect(extractDelta({})).toEqual({ content: "", reasoning: "" })
		expect(extractDelta(undefined)).toEqual({ content: "", reasoning: "" })
	})
})
