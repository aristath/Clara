import { readFileSync, writeFileSync, unlinkSync } from "node:fs"
import { join } from "node:path"
import { expect, it } from "vitest"
import { CLARA_DIR } from "../core/paths"
import { installSoundRecipe } from "./sounds"
import { validateRecipe, targetInvocation } from "./recipes"
import { ShortcodeParser, type ShortcodeInvocation } from "./parser"

it("installs the default once without overwriting operator changes or restoring deliberate deletion", () => {
	const path = join(CLARA_DIR, "shortcodes/sfx.json")
	installSoundRecipe()
	expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({
		tool_call: "play_sfx",
		has_content: true,
		show_content: false,
	})
	writeFileSync(path, "operator version")
	installSoundRecipe()
	expect(readFileSync(path, "utf8")).toBe("operator version")
	unlinkSync(path)
	installSoundRecipe()
	expect(() => readFileSync(path)).toThrow()
})

it("maps the hidden body to one ordered performance and keeps quoted examples inert", async () => {
	const recipe = validateRecipe("sfx", JSON.parse(readFileSync("data/shortcodes/sfx.json", "utf8")))
	const invocations: ShortcodeInvocation[] = [],
		output: string[] = []
	const parser = new ShortcodeParser(
		[{ recipe, revision: "fixture" }],
		(text) => output.push(text),
		(call) => invocations.push(call),
	)
	for (const part of [
		"`<sfx>example</sfx>` Hello ",
		"<sfx>laugh pause-1s ",
		"clean-throat-hard pause-500ms laugh",
		"</sfx> again.",
	])
		await parser.push(part)
	await parser.finish()
	expect(invocations).toHaveLength(1)
	expect(targetInvocation(recipe, invocations[0].props, invocations[0].content)).toMatchObject({
		name: "play_sfx",
		args: { sequence: "laugh pause-1s clean-throat-hard pause-500ms laugh" },
	})
	expect(output.join("")).toBe("`<sfx>example</sfx>` Hello  again.")
})

it("passes a duration attribute through the streaming parser to play_sfx", async () => {
	const recipe = validateRecipe("sfx", JSON.parse(readFileSync("data/shortcodes/sfx.json", "utf8")))
	const calls: ShortcodeInvocation[] = []
	const parser = new ShortcodeParser(
		[{ recipe, revision: "fixture" }],
		(text) => {
			expect(text).toBe("")
		},
		(call) => calls.push(call),
	)
	for (const chunk of ["<sfx dura", 'tion="20s">fast-', "breathing</sfx>"]) await parser.push(chunk)
	await parser.finish()
	expect(targetInvocation(recipe, calls[0].props, calls[0].content)).toEqual({
		name: "play_sfx",
		args: { sequence: "fast-breathing", duration: "20s" },
	})
})
it("adds duration to an existing recipe without replacing operator customization", () => {
	const path = join(CLARA_DIR, "shortcodes/sfx.json")
	unlinkSync(join(CLARA_DIR, "shortcodes/.sfx-duration-installed"))
	const legacy = validateRecipe("sfx", JSON.parse(readFileSync("data/shortcodes/sfx.json", "utf8")))
	delete legacy.props.duration
	delete legacy.tool_call_args.duration
	legacy.enabled = false
	legacy.description = "Operator description"
	legacy.usage = "Operator instructions"
	writeFileSync(path, JSON.stringify(legacy))
	installSoundRecipe()
	const updated = validateRecipe("sfx", JSON.parse(readFileSync(path, "utf8")))
	expect(updated).toMatchObject({
		enabled: false,
		description: "Operator description",
		props: { duration: { default: "30s" } },
		tool_call_args: { duration: "$props.duration" },
	})
	expect(updated.usage).toContain("Operator instructions")
	const content = readFileSync(path, "utf8")
	installSoundRecipe()
	expect(readFileSync(path, "utf8")).toBe(content)
	delete updated.props.duration
	delete updated.tool_call_args.duration
	writeFileSync(path, JSON.stringify(updated))
	installSoundRecipe()
	expect(JSON.parse(readFileSync(path, "utf8"))).not.toHaveProperty("props.duration")
})
