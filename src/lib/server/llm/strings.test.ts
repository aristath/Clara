import { describe, expect, it } from "vitest"
import { getBuiltinToolDefinitions } from "../tools/registry"
import { applyLlmStringsToToolDefinition, llmString, llmStringsPath } from "./strings"

describe("LLM strings", () => {
	it("loads model-facing text from the central editable file", () => {
		expect(llmStringsPath()).toMatch(/data\/llm-strings\.json$/)
		expect(
			llmString("tool_results.execution_error", { tool_name: "fixture", error: "2026-05-13 09:30:00" }),
		).toContain("2026-05-13 09:30:00")
	})

	it("applies central text to exposed tool definitions", () => {
		const byName = new Map(
			getBuiltinToolDefinitions()
				.filter((tool) => tool.type === "function")
				.map((tool) => [tool.function.name, tool]),
		)
		expect(byName.get("conversation_memory_write")?.function.description).toBe(
			llmString("tools.conversation_memory_write.description"),
		)
		const properties = byName.get("conversation_memory_write")?.function.parameters?.properties as Record<
			string,
			unknown
		>
		expect(properties.content).toMatchObject({
			description: llmString("tools.conversation_memory_write.parameters.content.description"),
		})
		expect(properties.event_at).toBeUndefined()
	})

	it("rejects missing template variables instead of silently blanking model-facing text", () => {
		expect(() => llmString("tool_results.execution_error")).toThrow(/Missing variable "tool_name"/)
	})

	it("requires central text for contextual and built-in tool definitions", () => {
		expect(() =>
			getBuiltinToolDefinitions({
				agentRunner: () => Promise.resolve(""),
				skills: [{ name: "imagegen", description: "Images", content: "# Skill" }],
			}),
		).not.toThrow()
	})

	it("does not silently fall back to TypeScript tool descriptions", () => {
		expect(() =>
			applyLlmStringsToToolDefinition({
				type: "function",
				function: {
					name: "missing_test_tool",
					description: "Hardcoded fallback",
					parameters: { type: "object", properties: {} },
				},
			}),
		).toThrow(/Missing LLM string "tools\.missing_test_tool\.description"/)
	})
})
