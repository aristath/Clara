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

it("maps the hidden body to one ordered performance and keeps quoted examples inert", () => {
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
		parser.push(part)
	parser.finish()
	expect(invocations).toHaveLength(1)
	expect(targetInvocation(recipe, invocations[0].props, invocations[0].content)).toMatchObject({
		name: "play_sfx",
		args: { sequence: "laugh pause-1s clean-throat-hard pause-500ms laugh" },
	})
	expect(output.join("")).toBe("`<sfx>example</sfx>` Hello  again.")
})
