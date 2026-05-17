import { describe, expect, it } from "vitest"
import { LLMOutputLoopError, LLMOutputLoopGuard } from "./repetition-guard"

function guard(repeats = 3) {
	return new LLMOutputLoopGuard({
		windowBytes: 64 * 1024,
		repeats,
		checkIntervalMs: 0,
	})
}

describe("LLMOutputLoopGuard", () => {
	it("detects exact tandem repetition at the suffix", () => {
		const g = guard(3)
		expect(g.observe("lead-in abcabc", 1)).toBeNull()
		expect(g.observe("abc", 2)).toMatchObject({
			period: 3,
			repeats: 3,
			snippet: "abc",
		})
	})

	it("does not flag similar but non-identical prose", () => {
		const g = guard(3)
		const prose = [
			"I'm checking the layout and thinking about alignment. ",
			"I'm checking the layout and thinking about spacing. ",
			"I'm checking the layout and thinking about hierarchy. ",
		].join("")
		expect(g.observe(prose, 1)).toBeNull()
	})

	it("throws a clear error when assertion sees a loop", () => {
		const g = guard(4)
		expect(() => g.assertSafe("xy".repeat(4), 1)).toThrow(LLMOutputLoopError)
		expect(() => g.assertSafe("xy".repeat(4), 1)).toThrow("exact block repeated 4 times")
	})

	it("keeps only the rolling tail when the window is exceeded", () => {
		const g = new LLMOutputLoopGuard({
			windowBytes: 12,
			repeats: 3,
			checkIntervalMs: 0,
		})
		expect(g.observe("prefix-that-gets-trimmed ", 1)).toBeNull()
		expect(g.observe("abcdabcdabcd", 2)).toMatchObject({ period: 4 })
	})

	it("matches the Go proxy cadence by not scanning before the first interval", () => {
		const g = new LLMOutputLoopGuard({
			windowBytes: 64 * 1024,
			repeats: 10,
			checkIntervalMs: 5000,
		})
		expect(g.observe("-".repeat(10), 1000)).toBeNull()
		expect(g.observe("", 6000)).toBeNull()
		expect(g.observe("still generating", 6000)).toBeNull()
	})
})
