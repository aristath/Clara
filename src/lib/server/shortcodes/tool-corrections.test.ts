import { expect, it } from "vitest"
import { inlineActionToolCorrection } from "./tool-corrections"
import { recipeName, validateRecipe } from "./recipes"

it("gives one concise usable correction instead of repeating the full action guide", () => {
	const recipe = validateRecipe("image", {
		description: "Make an image",
		usage: "Choose the scene you want to make.",
		has_content: true,
		tool_call: "set_status",
		tool_call_args: { text: "$content" },
		props: {
			style: { type: "string", default: 'A "quote" & O\'Brien <leaf>' },
			emotion: { type: "string", default: "warm", valid_options: ["warm", "calm"] },
			count: { type: "integer", default: 2 },
			scale: { type: "number", default: 0.5 },
			hidden: { type: "boolean", default: false },
			entities: { type: "array", default: ['O\'Brien & "Clara"'] },
			settings: { type: "object", default: { caption: 'a "leaf" & a branch' } },
			width: { type: "number", default: null, omit_if_default: true },
		},
	})
	const result = inlineActionToolCorrection(recipe)
	expect(result.ok).toBe(false)
	expect(result.data).toEqual({ inline_element: "image", executed: false })
	expect(result.text).toContain("Nothing was executed")
	expect(result.text).toContain("Minimal: <image>your content</image>")
	expect(result.text).toContain("All properties are optional")
	expect(result.text).not.toContain("set_status")
	expect(result.text).not.toContain(recipe.usage)
	expect(result.text.length).toBeLessThan(400)
})

it("explains bodyless elements and reserves the discovery entry point", () => {
	const recipe = validateRecipe("rest", {
		description: "Pause",
		has_content: false,
		tool_call: "autonomy_rest",
		props: { minutes: { type: "number", default: 5 } },
	})
	expect(inlineActionToolCorrection(recipe).text).toContain("Minimal: <rest/>")
	expect(inlineActionToolCorrection(recipe).text).toContain("This element has no body")
	expect(() => validateRecipe("tools_list", recipe)).toThrow("reserved")
	expect(recipeName("a".repeat(64))).toHaveLength(64)
	expect(() => recipeName("a".repeat(65))).toThrow("at most 64")
})
