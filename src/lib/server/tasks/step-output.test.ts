import { describe, expect, it } from "vitest"
import { normalizeJsonOutput, parseItems } from "./step-output"

describe("normalizeJsonOutput", () => {
	it("normalizes valid JSON", () => {
		expect(normalizeJsonOutput('{ "a": 1 }')).toBe('{"a":1}')
		expect(normalizeJsonOutput("[1, 2, 3]")).toBe("[1,2,3]")
	})

	it("normalizes a single fenced JSON block", () => {
		expect(normalizeJsonOutput('```json\n[{ "a": 1 }]\n```')).toBe('[{"a":1}]')
		expect(normalizeJsonOutput('```\n{ "ok": true }\n```')).toBe('{"ok":true}')
	})

	it("rejects empty output", () => {
		expect(() => normalizeJsonOutput("")).toThrow(/Step produced no output/)
		expect(() => normalizeJsonOutput("   ")).toThrow(/Step produced no output/)
	})

	it("normalizes embedded JSON surrounded by prose", () => {
		expect(normalizeJsonOutput('<think>plan</think>{"x":2}')).toBe('{"x":2}')
		expect(normalizeJsonOutput('Here is JSON:\n{"x":2}')).toBe('{"x":2}')
		expect(normalizeJsonOutput('Here are queries:\n```json\n["a","b"]\n```')).toBe('["a","b"]')
	})

	it("repairs JSON syntax errors after extracting the JSON candidate", () => {
		expect(normalizeJsonOutput("{a: 1,}")).toBe('{"a":1}')
		expect(normalizeJsonOutput("[1, 2,]")).toBe("[1,2]")
		expect(normalizeJsonOutput("Here is JSON:\n{rating: 0.75, rationale: 'Strong moat',}")).toBe(
			'{"rating":0.75,"rationale":"Strong moat"}',
		)
	})

	it("rejects output without a JSON candidate", () => {
		expect(() => normalizeJsonOutput("No JSON here")).toThrow()
		expect(() => normalizeJsonOutput('```json\n{"x":2\n```\nextra')).toThrow()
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
