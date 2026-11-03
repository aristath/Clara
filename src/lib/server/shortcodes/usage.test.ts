import { readFileSync } from "node:fs"
import { join } from "node:path"
import { expect, it } from "vitest"
import { shortcodeInstructions } from "./instructions"
import { validateRecipe, targetInvocation } from "./recipes"
import { ShortcodeParser, type ShortcodeInvocation } from "./parser"

const recipe = (name: string) =>
	validateRecipe(name, JSON.parse(readFileSync(join("data/shortcodes", name + ".json"), "utf8")))
it("renders the supplied how-to without repeating schema or implementation details", () => {
	const text = "Use <note>Tea in the garden</note> to write a note."
	const value = validateRecipe("note", {
		description: "Write a note",
		usage: text,
		has_content: true,
		tool_call: "note",
		props: { mode: { type: "string", default: null, omit_if_default: true } },
		tool_call_args: { text: "$content" },
		examples: ["<note>Duplicate example</note>"],
	})
	expect(shortcodeInstructions([{ recipe: value, revision: "test" }])).toContain(text)
	expect(shortcodeInstructions([{ recipe: value, revision: "test" }])).not.toMatch(
		/default=|mapped arguments|Minimal:|Duplicate example|Continuation after/,
	)
	expect(validateRecipe("note", value).usage).toBe(text)
	for (const usage of ["", "   ", false, {}, []])
		expect(() => validateRecipe("note", { ...value, usage })).toThrow("usage")
})
it("lists every available image style in the how-to without a catalog lookup", () => {
	const styles = JSON.parse(readFileSync("data/playbooks/generate-clara-image/styles.json", "utf8")) as {
		id: string
	}[]
	for (const name of ["image", "edit_image"]) {
		const r = recipe(name)
		for (const style of styles) expect(r.usage).toContain(style.id)
		for (const model of r.props.model.valid_options!) expect(r.usage).toContain(String(model))
		expect(r.usage).toContain('style="retroanime"')
	}
	const text = shortcodeInstructions(
		["image", "edit_image", "video"].map((name) => ({ recipe: recipe(name), revision: "test" })),
	)
	expect(text).not.toMatch(/ComfyUI|ModelSamplingSD3|recipe\.json|ReID|mapped arguments|default=null|VAEDecode/)
	const mediaGuidance = text.slice(text.indexOf(recipe("image").usage!))
	for (const name of ["image", "video"])
		expect(recipe(name).usage).toContain("The pipeline supplies my configured appearance")
	expect(recipe("video").usage).toContain("Leave ordinary breathing and incidental motion implicit")
	expect(mediaGuidance.length).toBeLessThan(5000)
})
it("executes the documented anime shortcode with the same inherited defaults", async () => {
	const r = recipe("image"),
		calls: ShortcodeInvocation[] = []
	const parser = new ShortcodeParser(
		[{ recipe: r, revision: "test" }],
		() => undefined,
		(call) => calls.push(call),
	)
	await parser.push('<image style="retroanime">Clara reading by a window</image>')
	await parser.finish()
	expect(calls).toHaveLength(1)
	expect(calls[0].error).toBeUndefined()
	expect(targetInvocation(calls[0].recipe, calls[0].props, calls[0].content)).toEqual({
		name: "run_playbook",
		args: {
			playbook_id: "generate-clara-image",
			inputs: { style: "retroanime", prompt: "Clara reading by a window" },
		},
	})
})

it.each([true, false])("passes explicit=%s as a boolean without changing the selected style", async (explicit) => {
	const r = recipe("image"),
		calls: ShortcodeInvocation[] = []
	const parser = new ShortcodeParser(
		[{ recipe: r, revision: "test" }],
		() => undefined,
		(call) => calls.push(call),
	)
	await parser.push(`<image explicit="${explicit}" style="retroanime">A garden</image>`)
	await parser.finish()
	expect(calls).toHaveLength(1)
	expect(calls[0].error).toBeUndefined()
	expect(targetInvocation(r, calls[0].props, calls[0].content).args).toMatchObject({
		playbook_id: "generate-clara-image",
		inputs: { prompt: "A garden", explicit, style: "retroanime" },
	})
})

it.each([
	["display", "<display/>", { mode: "face", text: "" }],
	["display", '<display mode="media" asset_id="saved-image"/>', { mode: "media", asset_id: "saved-image", text: "" }],
	["display", '<display mode="rest"/>', { mode: "rest", text: "" }],
	["display", '<display mode="gallery"/>', { mode: "gallery", text: "" }],
	["display", '<display expression="happy">Hello.</display>', { expression: "happy", text: "Hello." }],
	["attention", "<attention/>", { message: "" }],
	["attention", "<attention>Hello.</attention>", { message: "Hello." }],
] as const)("accepts the shipped optional-body example %s: %s", async (name, text, args) => {
	const r = recipe(name)
	for (let boundary = 0; boundary <= text.length; boundary++) {
		const calls: ShortcodeInvocation[] = []
		const parser = new ShortcodeParser(
			[{ recipe: r, revision: "test" }],
			() => undefined,
			(call) => calls.push(call),
		)
		await parser.push(text.slice(0, boundary))
		await parser.push(text.slice(boundary))
		await parser.finish()
		expect(calls).toHaveLength(1)
		expect(calls[0].error).toBeUndefined()
		expect(targetInvocation(r, calls[0].props, calls[0].content).args).toMatchObject(args)
	}
})

it("keeps required content and invalid content declarations guarded", async () => {
	expect(() =>
		validateRecipe("test", {
			description: "test",
			has_content: false,
			content_required: true,
			tool_call: "presence_write",
		}),
	).toThrow("has_content")
	expect(() =>
		validateRecipe("test", {
			description: "test",
			has_content: true,
			content_required: "false",
			tool_call: "presence_write",
		}),
	).toThrow("boolean")
	const calls: ShortcodeInvocation[] = []
	const parser = new ShortcodeParser(
		[{ recipe: recipe("image"), revision: "test" }],
		() => undefined,
		(call) => calls.push(call),
	)
	await parser.push("<image/>")
	await parser.finish()
	expect(calls[0].error).toContain("Content is missing")
})
