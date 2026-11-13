import { describe, it, expect } from "vitest"
import { parseSegments } from "../../apps/clara-ui/src/browser/index.js"

describe("parseSegments", () => {
	it("text-only content returns a single text segment", () => {
		expect(parseSegments("hello world")).toEqual([{ type: "text", text: "hello world" }])
	})

	it("think-only content returns a single think segment", () => {
		expect(parseSegments("<think>pondering</think>")).toEqual([{ type: "think", text: "pondering" }])
	})

	it("mixed text and think segments", () => {
		expect(parseSegments("a<think>b</think>c")).toEqual([
			{ type: "text", text: "a" },
			{ type: "think", text: "b" },
			{ type: "text", text: "c" },
		])
	})

	it("an unclosed <think> is preserved as a trailing think segment", () => {
		expect(parseSegments("intro<think>still streaming")).toEqual([
			{ type: "text", text: "intro" },
			{ type: "think", text: "still streaming" },
		])
	})

	it("empty string returns an empty array", () => {
		expect(parseSegments("")).toEqual([])
	})
})
