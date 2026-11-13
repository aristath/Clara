import { describe, expect, it } from "vitest"
import { reasoningOptions, resolveReasoningEffort } from "./model-routing"

describe("native reasoning policy for retained execution hosts", () => {
	it.each([
		{ settings: {}, levels: ["low", "medium", "xhigh"], defaultEffort: "xhigh" },
		{ settings: { reasoningLevels: [] }, levels: [], defaultEffort: undefined },
		{
			settings: { reasoningLevels: ["custom-quick", "custom-deep"], defaultReasoningEffort: "custom-deep" },
			levels: ["custom-quick", "custom-deep"],
			defaultEffort: "custom-deep",
		},
		{
			settings: { reasoningLevels: ["off", "deep"], defaultReasoningEffort: "off" },
			levels: ["off", "deep"],
			defaultEffort: "off",
		},
		{
			settings: { reasoningLevels: ["deep"], defaultReasoningEffort: "removed" },
			levels: ["deep"],
			defaultEffort: "deep",
		},
		{
			settings: { defaultReasoningEffort: " medium " },
			levels: ["low", "medium", "xhigh"],
			defaultEffort: "medium",
		},
		{ settings: { defaultReasoningEffort: "" }, levels: ["low", "medium", "xhigh"], defaultEffort: "xhigh" },
	])(
		"keeps native configured labels and recovers an unavailable selection: $settings",
		({ settings, levels, defaultEffort }) => {
			const actual = reasoningOptions(settings)
			expect(actual.levels).toEqual(levels)
			expect(actual.defaultEffort).toBe(defaultEffort)
			for (const selected of [undefined, null, false, 3, "removed"])
				expect(resolveReasoningEffort(settings, selected)).toBe(defaultEffort)
		},
	)
	it("uses a selected configured label without changing the default", () => {
		const settings = { reasoningLevels: ["quick", "deep"], defaultReasoningEffort: "deep" }
		expect(resolveReasoningEffort(settings, "quick")).toBe("quick")
		expect(reasoningOptions(settings).defaultEffort).toBe("deep")
	})
})
