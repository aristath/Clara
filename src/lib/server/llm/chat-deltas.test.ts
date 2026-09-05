import { describe, expect, it } from "vitest"
import { reasoningDelta } from "./chat-deltas"

describe("reasoningDelta", () => {
	it("reads the reasoning field emitted by current vLLM", () => {
		expect(reasoningDelta({ reasoning: "inspect the state" } as never)).toBe("inspect the state")
	})

	it("retains compatibility with legacy reasoning fields", () => {
		expect(reasoningDelta({ reasoning_content: "older", thinking: " provider" } as never)).toBe("older provider")
	})

	it("ignores absent and non-string reasoning", () => {
		expect(reasoningDelta(undefined)).toBe("")
		expect(reasoningDelta({ reasoning: null } as never)).toBe("")
	})
})
