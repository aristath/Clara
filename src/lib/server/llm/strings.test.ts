import * as settingsModule from "../core/settings"
import { describe, expect, it, vi } from "vitest"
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
		const selected = vi
			.spyOn(settingsModule, "loadDeviceSettings")
			.mockReturnValue({ memoryEngine: "legacy" } as import("@clara/shared").DeviceSettings)
		const byName = new Map(
			getBuiltinToolDefinitions()
				.filter((tool) => tool.type === "function")
				.map((tool) => [tool.function.name, tool]),
		)
		expect(byName.get("memory_create")?.function.description).toBe(llmString("tools.memory_create.description"))
		const properties = byName.get("memory_create")?.function.parameters?.properties as Record<string, unknown>
		expect(properties.content).toMatchObject({
			description: llmString("tools.memory_create.parameters.content.description"),
		})
		expect(properties.event_at).toBeUndefined()
		selected.mockRestore()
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
