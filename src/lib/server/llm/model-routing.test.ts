import { describe, expect, it } from "vitest"
import { reasoningOptions, resolveReasoningEffort } from "./model-routing"
import { reasoningOptions as browserOptions, resolveReasoningEffort as browserEffort } from "@clara/shared"

describe("native reasoning policy for retained execution hosts", () => {
	it.each([
		{},
		{ reasoningLevels: [] },
		{ reasoningLevels: ["custom-quick", "custom-deep"], defaultReasoningEffort: "custom-deep" },
		{ reasoningLevels: ["off", "deep"], defaultReasoningEffort: "off" },
		{ reasoningLevels: ["deep"], defaultReasoningEffort: "removed" },
		{ defaultReasoningEffort: " medium " },
		{ defaultReasoningEffort: "" },
	])("keeps configured labels and selection results for %j", (settings) => {
		const expected = browserOptions(settings)
		const actual = reasoningOptions(settings)
		expect(actual.levels).toEqual(expected.levels)
		expect(actual.defaultEffort).toEqual(expected.defaultEffort)
		for (const selected of [undefined, null, false, 3, "off", "low", "custom-deep", "removed"])
			expect(resolveReasoningEffort(settings, selected)).toEqual(browserEffort(settings, selected))
	})
})
