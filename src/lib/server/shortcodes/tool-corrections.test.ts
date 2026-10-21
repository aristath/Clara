import { expect, it } from "vitest"
import { inlineActionToolCorrection, inlineActionTools } from "./tool-corrections"
import { recipeName, validateRecipe } from "./recipes"
import { ShortcodeParser, type ShortcodeInvocation } from "./parser"

it("generates complete correction syntax from recipe properties even with a custom usage guide", () => {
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
	expect(result.text).toContain('allowed=["warm","calm"]')
	expect(result.text).toContain("width: number; default=null; omit to inherit")
	expect(result.text).toContain(recipe.usage)
	expect(result.text).not.toContain("set_status")
	const attributes = result.text
		.split("\n")
		.filter((line) => line.startsWith("Attribute syntax: "))
		.map((line) => line.slice("Attribute syntax: ".length))
		.join(" ")
	const calls: ShortcodeInvocation[] = []
	const parser = new ShortcodeParser(
		[{ recipe, revision: "test" }],
		() => undefined,
		(call) => calls.push(call),
	)
	parser.push(`<image ${attributes}>A garden</image>`)
	parser.finish()
	expect(calls).toHaveLength(1)
	expect(calls[0].error).toBeUndefined()
	expect(calls[0].props).toEqual(
		Object.fromEntries(Object.entries(recipe.props).map(([name, property]) => [name, property.default])),
	)
	expect(inlineActionTools([{ recipe, revision: "test" }])[0]).toMatchObject({
		type: "function",
		function: { name: "image", parameters: { type: "object", properties: {}, additionalProperties: true } },
	})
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
	expect(() => validateRecipe("tool_search", recipe)).toThrow("reserved")
	expect(recipeName("a".repeat(64))).toHaveLength(64)
	expect(() => recipeName("a".repeat(65))).toThrow("at most 64")
})
