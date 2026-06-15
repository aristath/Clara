import { describe, it, expect } from "vitest"
import { buildAssistantMessage, buildToolMessage } from "./history"
import type { ToolCall } from "./tool-call-accumulator"

const call: ToolCall = { id: "c1", name: "get_weather", arguments: '{"city":"Corinth"}' }

describe("buildAssistantMessage", () => {
	it("carries tool calls with their ids and types", () => {
		const msg = buildAssistantMessage("", [call])
		expect(msg.role).toBe("assistant")
		expect(msg.tool_calls).toEqual([
			{ id: "c1", type: "function", function: { name: "get_weather", arguments: '{"city":"Corinth"}' } },
		])
	})

	it("uses content null when there is no text alongside tool calls", () => {
		expect(buildAssistantMessage("", [call]).content).toBeNull()
	})

	it("is a plain text turn with no tool_calls field when there are no calls", () => {
		const msg = buildAssistantMessage("Here is the answer.", [])
		expect(msg.content).toBe("Here is the answer.")
		expect(msg.tool_calls).toBeUndefined()
	})
})

describe("buildToolMessage", () => {
	it("pairs the result to the originating tool call id", () => {
		const msg = buildToolMessage(call, "18°C and sunny")
		expect(msg).toEqual({ role: "tool", tool_call_id: "c1", content: "18°C and sunny" })
	})
})
