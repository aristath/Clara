import { describe, expect, it } from "vitest"
import {
	chatReasoningOptions,
	reasoningOptions,
	resolveChatReasoningEffort,
	resolveWorkerReasoningEffort,
} from "./reasoning"

describe("chat reasoning off", () => {
	it("adds off to existing configured labels while preserving defaults and worker behavior", () => {
		const settings = { reasoningLevels: ["quick", "deep"], defaultReasoningEffort: "deep" }
		expect(chatReasoningOptions(settings)).toEqual({ levels: ["off", "quick", "deep"], defaultEffort: "deep" })
		expect(resolveChatReasoningEffort(settings, "off")).toBe("off")
		expect(resolveChatReasoningEffort(settings, "quick")).toBe("quick")
		expect(resolveChatReasoningEffort(settings, "unknown")).toBe("deep")
		expect(resolveChatReasoningEffort(settings, null)).toBe("deep")
		expect(reasoningOptions(settings).levels).toEqual(["quick", "deep"])
		expect(resolveWorkerReasoningEffort(settings, undefined)).toBe("quick")
	})

	it("keeps reasoning controls disabled when no model levels are configured", () => {
		const settings = { reasoningLevels: [] }
		expect(chatReasoningOptions(settings)).toEqual({ levels: [], defaultEffort: undefined })
		expect(resolveChatReasoningEffort(settings, "off")).toBeUndefined()
	})

	it("does not duplicate off when it is already configured", () => {
		expect(chatReasoningOptions({ reasoningLevels: ["low", "off", "xhigh"] }).levels).toEqual([
			"off",
			"low",
			"xhigh",
		])
		expect(chatReasoningOptions().defaultEffort).toBe("xhigh")
	})
})
