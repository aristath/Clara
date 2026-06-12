import { describe, expect, it } from "vitest"
import {
	formatToolCallTrace,
	formatToolResultTrace,
	shouldShowToolStreamTrace,
	stripToolTraceBlocks,
} from "@clara/shared"

describe("tool traces", () => {
	it("formats call arguments and results as visible trace blocks", () => {
		const call = formatToolCallTrace("run_shell", { cmd: "date", workdir: "/tmp" })
		const result = formatToolResultTrace("run_shell", "Exit code: 0\nMonday")

		expect(call).toContain("Tool call: `run_shell`")
		expect(call).toContain('"cmd": "date"')
		expect(result).toContain("Tool result: `run_shell`")
		expect(result).toContain("Exit code: 0\nMonday")
	})

	it("strips detailed and legacy tool annotations from persisted chat history", () => {
		const result = "line with ``` fenced content"
		const text = [
			"before",
			formatToolCallTrace("read_file", { path: "/tmp/a.txt" }),
			formatToolResultTrace("read_file", result),
			"[calling tools: old_tool]",
			"after",
		].join("\n")

		expect(stripToolTraceBlocks(text)).toBe("before\n\nafter")
	})

	it("hides avatar expression inventory traces only", () => {
		expect(shouldShowToolStreamTrace("avatar_list_expressions")).toBe(false)
		expect(shouldShowToolStreamTrace("avatar_set_expression")).toBe(true)
		expect(shouldShowToolStreamTrace("run_shell")).toBe(true)
	})
})
