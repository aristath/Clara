import { describe, expect, it } from "vitest"
import { limitToolResultText, TOOL_RESULT_LIMIT_CHARS } from "./output-limit"

describe("tool output limit", () => {
	it("keeps results at the limit", () => {
		const result = "x".repeat(TOOL_RESULT_LIMIT_CHARS)
		expect(limitToolResultText(result)).toBe(result)
	})

	it("omits results over the limit", () => {
		const result = "x".repeat(TOOL_RESULT_LIMIT_CHARS + 1)
		const limited = limitToolResultText(result)
		expect(limited).toContain("Tool output omitted because it was too large.")
		expect(limited).toContain(`Size: ${TOOL_RESULT_LIMIT_CHARS + 1} characters.`)
		expect(limited).toContain(`Limit: ${TOOL_RESULT_LIMIT_CHARS} characters.`)
		expect(limited).not.toContain(result)
	})
})
