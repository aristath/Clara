import { describe, expect, it } from "vitest"
import { interpretationCall } from "./interpretation-engine"

const parseItems = (raw: string, mode: string) => interpretationCall("items", [raw, mode])
const formatLoopSummary = (count: number, outputs: string[] = []) =>
	interpretationCall<string>("summary", [count, outputs])

describe("JSON step output", () => {
	it("normalizes valid JSON", () => {
		expect(interpretationCall<string>("output", ['{ "a": 1 }'])).toBe('{"a":1}')
		expect(interpretationCall<string>("output", ["[1, 2, 3]"])).toBe("[1,2,3]")
	})

	it("normalizes a single fenced JSON block", () => {
		expect(interpretationCall<string>("output", ['```json\n[{ "a": 1 }]\n```'])).toBe('[{"a":1}]')
		expect(interpretationCall<string>("output", ['```\n{ "ok": true }\n```'])).toBe('{"ok":true}')
	})

	it("rejects empty output", () => {
		expect(() => interpretationCall<string>("output", [""])).toThrow(/Step produced no output/)
		expect(() => interpretationCall<string>("output", ["   "])).toThrow(/Step produced no output/)
	})

	it("normalizes embedded JSON surrounded by prose", () => {
		expect(interpretationCall<string>("output", ['<think>plan</think>{"x":2}'])).toBe('{"x":2}')
		expect(interpretationCall<string>("output", ['Here is JSON:\n{"x":2}'])).toBe('{"x":2}')
		expect(interpretationCall<string>("output", ['Here are queries:\n```json\n["a","b"]\n```'])).toBe('["a","b"]')
	})

	it("repairs JSON syntax errors after extracting the JSON candidate", () => {
		expect(interpretationCall<string>("output", ["{a: 1,}"])).toBe('{"a":1}')
		expect(interpretationCall<string>("output", ["[1, 2,]"])).toBe("[1,2]")
		expect(interpretationCall<string>("output", ["Here is JSON:\n{rating: 0.75, rationale: 'Strong moat',}"])).toBe(
			'{"rating":0.75,"rationale":"Strong moat"}',
		)
	})

	it("rejects output without a JSON candidate", () => {
		expect(() => interpretationCall<string>("output", ["No JSON here"])).toThrow()
		expect(() => interpretationCall<string>("output", ['```json\n{"x":2\n```\nextra'])).toThrow()
	})
})

describe("parseItems", () => {
	it("parses line items when explicitly configured", () => {
		expect(parseItems("alpha\n\n beta ", "lines")).toEqual({ items: ["alpha", "beta"] })
	})

	it("parses JSON arrays without fallback behavior", () => {
		expect(parseItems('["a", {"b": 2}]', "json-array")).toEqual({ items: ["a", '{"b":2}'] })
		expect(() => parseItems('{"a":1}', "json-array")).toThrow(/JSON array expected/)
		expect(() => parseItems("a\nb", "json-array")).toThrow()
	})
})

describe("formatLoopSummary", () => {
	it("singularizes for 1 iteration", () => {
		expect(formatLoopSummary(1)).toBe("Completed 1 iteration")
	})

	it("pluralizes for 0", () => {
		expect(formatLoopSummary(0)).toBe("Completed 0 iterations")
	})

	it("pluralizes for many", () => {
		expect(formatLoopSummary(17)).toBe("Completed 17 iterations")
	})

	it("output stays small even for very large counts", () => {
		expect(formatLoopSummary(1_000_000).length).toBeLessThan(40)
	})

	it("includes bounded per-iteration output summaries", () => {
		const summary = formatLoopSummary(2, ["first result", "second\nresult"])
		expect(summary).toContain("Completed 2 iterations:")
		expect(summary).toContain("- 0: first result")
		expect(summary).toContain("- 1: second result")
	})

	it("clips long iteration outputs", () => {
		const summary = formatLoopSummary(1, ["x".repeat(1000)])
		expect(summary.length).toBeLessThan(320)
		expect(summary).toContain("...")
	})
})
