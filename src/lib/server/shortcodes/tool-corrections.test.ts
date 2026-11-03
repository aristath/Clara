import { expect, it } from "vitest"
import { inlineActionToolCorrection, inlineActionToolName } from "./tool-corrections"
import { recipeName, validateRecipe } from "./recipes"
import { ShortcodeParser, type ShortcodeInvocation } from "./parser"

it("generates complete correction syntax from recipe properties even with a custom usage guide", async () => {
	const recipe = validateRecipe("illustration", {
		description: "Make an image",
		usage: "Choose the scene you want to make.",
		has_content: true,
		tool_call: "presence_write",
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
	expect(result.data).toEqual({ inline_element: "illustration", executed: false })
	expect(result.text).toContain("Nothing was executed")
	expect(result.text).toContain("Minimal: <illustration>your content</illustration>")
	expect(result.text).toContain('allowed=["warm","calm"]')
	expect(result.text).toContain("width: number; default=null; omit to inherit")
	expect(result.text).toContain(recipe.usage)
	expect(result.text).not.toContain("presence_write")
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
	await parser.push(`<illustration ${attributes}>A garden</illustration>`)
	await parser.finish()
	expect(calls).toHaveLength(1)
	expect(calls[0].error).toBeUndefined()
	expect(calls[0].props).toEqual(
		Object.fromEntries(Object.entries(recipe.props).map(([name, property]) => [name, property.default])),
	)
})

it("explains bodyless elements and reserves the discovery entry point", () => {
	const recipe = validateRecipe("pause", {
		description: "Pause",
		has_content: false,
		tool_call: "presence_write",
		props: { minutes: { type: "number", default: 5 } },
	})
	expect(inlineActionToolCorrection(recipe).text).toContain("Minimal: <pause/>")
	expect(inlineActionToolCorrection(recipe).text).toContain("This element has no body")
	expect(() => validateRecipe("tools_list", recipe)).toThrow("reserved")
	expect(recipeName("a".repeat(64))).toHaveLength(64)
	expect(() => recipeName("a".repeat(65))).toThrow("at most 64")
})

it.each([
	'display mode="media" asset_id="saved-image"/',
	'<display mode="media" asset_id="saved-image"/>',
	'  display mode="media" asset_id="saved-image"/  ',
])("preserves the intended image when markup is submitted as a tool name: %s", (name) => {
	const recipe = validateRecipe("display", {
		description: "Choose my screen",
		has_content: true,
		content_required: false,
		tool_call: "display_set",
		props: {
			mode: { type: "string", default: "face" },
			asset_id: { type: "string", default: null, omit_if_default: true },
		},
	})
	const result = inlineActionToolCorrection(recipe, name)
	expect(result).toMatchObject({ ok: false, data: { inline_element: "display", executed: false } })
	expect(result.text).toContain('Write: <display mode="media" asset_id="saved-image"/>')
	expect(result.text).not.toContain("display_set")
	expect(result.text.length).toBeLessThan(300)
})

it("escapes attribute data and refuses to repeat unrelated extra actions", () => {
	const recipe = validateRecipe("notice", {
		description: "Choose a notice",
		has_content: true,
		content_required: false,
		tool_call: "presence_write",
		props: { caption: { type: "string", default: "" }, settings: { type: "object", default: {} } },
	})
	const value = inlineActionToolCorrection(
		recipe,
		`notice caption="A &quot;quote&quot; &amp; &lt;image/&gt;" settings='{"name":"O&apos;Brien"}'/`,
	)
	expect(value.text).toContain('caption="A &quot;quote&quot; &amp; &lt;image/&gt;"')
	expect(value.text).toContain(`settings='{"name":"O&apos;Brien"}'`)
	const extra = inlineActionToolCorrection(recipe, "<notice/><illustration>unrelated action</illustration>")
	expect(extra.text).not.toContain("unrelated action")
	expect(extra.text).toContain("Minimal:")
})

it.each(["display_set", "display-other", "mcp__display", "other <display/>"])(
	"does not mistake another tool for display: %s",
	(name) => {
		expect(inlineActionToolName(name)).not.toBe("display")
	},
)
