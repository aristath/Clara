import { describe, it, expect, beforeEach } from "vitest"
import { mkdtempSync, writeFileSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { validateRecipe, resolveArguments, resolveProperties, targetInvocation, type RecipeSnapshot } from "./recipes"
import { ShortcodeParser, type ShortcodeInvocation } from "./parser"
import { ShortcodeStore } from "./store"
import { loadShortcodeSnapshot } from "./snapshot"
import { validateRecipeTarget } from "./capabilities"
import type OpenAI from "openai"

const definition = {
	description: "Save a private state",
	has_content: true,
	show_content: false,
	props: {
		style: { type: "string", default: "warm", valid_options: ["warm", "whispering"] },
		count: { type: "integer", default: 1 },
		enabled: { type: "boolean", default: true },
	},
	tool_call: "presence_write",
	tool_call_args: { text: "$content" },
}
const snapshot = (): RecipeSnapshot => ({ recipe: validateRecipe("note", definition), revision: "revision-1" })
async function parse(text: string, chunks = [text], normal = true) {
	let rendered = ""
	const calls: ShortcodeInvocation[] = []
	const parser = new ShortcodeParser(
		[snapshot()],
		(text) => (rendered += text),
		(value) => calls.push(value),
	)
	for (const chunk of chunks) await parser.push(chunk)
	await parser.finish(normal)
	return { rendered, calls }
}
const target: OpenAI.Chat.ChatCompletionTool = {
	type: "function",
	function: {
		name: "presence_write",
		parameters: {
			type: "object",
			properties: { text: { type: "string" } },
			required: ["text"],
			additionalProperties: false,
		},
	},
}

describe("shortcode recipes and streaming interpretation", () => {
	it("uses valid defaults and corrects clear property typos without changing intended content", async () => {
		const { calls, rendered } = await parse(
			'Before <note styel="WHISPERING" count="2" enabled="no">Hello &amp; goodbye</note> after',
		)
		expect(rendered).toBe("Before  after")
		expect(calls).toHaveLength(1)
		expect(calls[0].props).toEqual({ style: "whispering", count: 2, enabled: false })
		expect(calls[0].content).toBe("Hello & goodbye")
		expect(calls[0].raw).toContain('styel="WHISPERING"')
		expect(calls[0].notes).toContain("Interpreted styel as style")
	})
	it("produces identical invocations across every chunk boundary and single-character streams", async () => {
		const text = 'Start <note styel="whispering">hello</note> end'
		const expected = await parse(text)
		for (let i = 0; i <= text.length; i++)
			expect(await parse(text, [text.slice(0, i), text.slice(i)])).toEqual(expected)
		expect(await parse(text, [...text])).toEqual(expected)
	})
	it("applies defaults for invalid values and unknown attributes", async () => {
		const { calls } = await parse('<note style="bad" count="oops" enabled="maybe" unexpected="x">hello</note>')
		expect(calls[0].props).toEqual({ style: "warm", count: 1, enabled: true })
		expect(calls[0].notes).toHaveLength(4)
	})
	it.each(["<note>hello", "<note>hello</note"])(
		"recovers incomplete ending %s only on normal finish",
		async (text) => {
			const { calls } = await parse(text)
			expect(calls).toHaveLength(1)
			expect(calls[0].content).toBe("hello")
			expect((await parse(text, [text], false)).calls).toEqual([])
		},
	)
	it("never invents missing content", async () =>
		expect((await parse("<note/>")).calls[0].error).toContain("Content is missing"))
	it.each([
		"`<note>example</note>`",
		"``<note>example</note>``",
		"```xml\n<note>example</note>\n```",
		"~~~xml\n<note>example</note>\n~~~",
		"> <note>example</note>\n",
		'"<note>example</note>"',
		"'<note>example</note>'",
		"“<note>example</note>”",
		"\\<note>example</note>",
		"&lt;note>example&lt;/note>",
		'<think>"I think <note>reasoning</note></think>',
	])("leaves literal or reasoning text inert: %s", async (text) => {
		expect((await parse(text, [...text])).calls).toEqual([])
		expect((await parse(text, [...text])).rendered).toBe(text)
	})
	it.each([
		'<clara_runtime>{"expression":"<note>must not execute</note>"}</clara_runtime>',
		"<clara_recollection><note>must not execute</note></clara_recollection>",
		"<clara_runtime><note>unfinished",
		'[SHORTCODE <note>; call_id="old"]',
		'[<note> ✓; call_id="old"]',
		'[<note> pending; job_id="job"]',
		'[<note> unknown; job_id="job"]',
		'[<note> cancelled; job_id="job"]',
		'[<note> failed; job_id="job"]',
		"<clara_runtime><clara_runtime>inner</clara_runtime><note>ignore</note></clara_runtime>",
	])("keeps runtime observations inert at every stream boundary: %s", async (text) => {
		for (let i = 0; i <= text.length; i++) {
			const result = await parse(text, [text.slice(0, i), text.slice(i)])
			expect(result.calls).toEqual([])
			expect(result.rendered).toBe("")
		}
		expect(await parse(text, [...text])).toEqual({ calls: [], rendered: "" })
	})
	it("recovers the incident's surrounding reply without executing its legacy marker", async () => {
		const text =
			'[SHORTCODE <note>; call_id="old"]Read through — all the way.\n<clara_recollection><note>echo</note></clara_recollection>'
		expect(await parse(text, [...text])).toEqual({ calls: [], rendered: "Read through — all the way.\n" })
		expect(
			(
				await parse("<clara_runtime>private</clara_runtime><note>fresh</note>", [
					..."<clara_runtime>private</clara_runtime><note>fresh</note>",
				])
			).calls.map((c) => c.content),
		).toEqual(["fresh"])
	})
	it.each([
		"`<clara_runtime><note>example</note></clara_runtime>`",
		"```xml\n<clara_runtime><note>example</note></clara_runtime>\n```",
		"> <clara_runtime><note>example</note></clara_runtime>",
	])("keeps literal runtime examples visible: %s", async (text) => {
		expect(await parse(text, [...text])).toEqual({ calls: [], rendered: text })
	})
	it("resumes parsing after reasoning, quoted text, fenced examples and blockquotes", async () => {
		const prefix =
			'<think>"unfinished quote ` <note>ignore</note></think>\n```xml\n<note>ignore</note>\n```\n> <note>ignore</note>\n'
		expect(
			(await parse(prefix + "<note>execute</note>", [...(prefix + "<note>execute</note>")])).calls.map(
				(c) => c.content,
			),
		).toEqual(["execute"])
	})
	it("executes complete invocations before generation ends and never repeats on finish", async () => {
		let calls = 0
		const p = new ShortcodeParser(
			[snapshot()],
			() => undefined,
			() => calls++,
		)
		await p.push("<note>now</note>")
		expect(calls).toBe(1)
		await p.finish()
		await p.finish()
		expect(calls).toBe(1)
	})
	it("recovers incomplete content-free invocations with defaults", async () => {
		const calls: ShortcodeInvocation[] = []
		const s = {
			...snapshot(),
			recipe: validateRecipe("ping", {
				description: "Read docs",
				has_content: false,
				props: {},
				tool_call: "list_docs",
				tool_call_args: {},
			}),
		}
		const p = new ShortcodeParser(
			[s],
			() => undefined,
			(c) => calls.push(c),
		)
		await p.push("<ping")
		expect(calls).toEqual([])
		await p.finish()
		expect(calls).toHaveLength(1)
		expect(calls[0].props).toEqual({})
	})
	it("preserves typed nested arguments and literal dollars", () => {
		const recipe = validateRecipe("nested", {
			...definition,
			tool_call_args: {
				text: "$content",
				nested: ["$props.count", { enabled: "$props.enabled", literal: "$$content" }],
			},
		})
		expect(resolveArguments(recipe, { count: 3, enabled: false }, "exact text")).toEqual({
			text: "exact text",
			nested: [3, { enabled: false, literal: "$content" }],
		})
		expect(
			targetInvocation(
				{ ...recipe, tool_call: undefined, playbook: "capture" },
				{ count: 3, enabled: false },
				"text",
			),
		).toEqual({
			name: "run_playbook",
			args: {
				playbook_id: "capture",
				inputs: { text: "text", nested: [3, { enabled: false, literal: "$content" }] },
			},
		})
	})
	it("compares object options structurally and parses typed JSON attributes", async () => {
		const recipe = validateRecipe("typed", {
			description: "Typed arguments",
			has_content: false,
			props: {
				options: { type: "object", default: { b: 2, a: 1 }, valid_options: [{ a: 1, b: 2 }] },
				items: { type: "array", default: [] },
			},
			tool_call: "test",
			tool_call_args: {},
		})
		const calls: ShortcodeInvocation[] = []
		const p = new ShortcodeParser(
			[{ recipe, revision: "v1" }],
			() => undefined,
			(c) => calls.push(c),
		)
		await p.push(`<typed options='{"a":1,"b":2}' items='[1,true]'/>`)
		await p.finish()
		expect(calls[0].props).toEqual({ options: { a: 1, b: 2 }, items: [1, true] })
	})
	it("inherits target defaults without losing explicit zero, false, empty and nested overrides", () => {
		const recipe = validateRecipe("inherit", {
			...definition,
			props: {
				steps: { type: "integer", default: null, omit_if_default: true },
				flag: { type: "boolean", default: null, omit_if_default: true },
				text: { type: "string", default: null, omit_if_default: true },
				items: { type: "array", default: null, omit_if_default: true },
				options: { type: "object", default: null, omit_if_default: true },
			},
			tool_call_args: {
				steps: "$props.steps",
				flag: "$props.flag",
				text: "$props.text",
				items: "$props.items",
				nested: { options: "$props.options", literal: null },
				positions: ["$props.steps", null],
			},
		})
		expect(resolveArguments(recipe, resolveProperties(recipe, {}).props, "")).toEqual({
			nested: { literal: null },
			positions: [null, null],
		})
		const explicit = resolveProperties(recipe, { steps: "0", flag: "false", text: "", items: "[]", options: "{}" })
		expect(explicit.notes).toEqual([])
		expect(resolveArguments(recipe, explicit.props, "")).toEqual({
			steps: 0,
			flag: false,
			text: "",
			items: [],
			nested: { options: {}, literal: null },
			positions: [0, null],
		})
		const reset = resolveProperties(recipe, { steps: "null", flag: "NULL", items: "invalid" })
		expect(reset.props.steps).toBeNull()
		expect(reset.props.flag).toBeNull()
		expect(reset.notes).toHaveLength(1)
		expect(() =>
			validateRecipe("inherit", { ...definition, props: { text: { type: "string", default: null } } }),
		).toThrow("default")
		expect(() =>
			validateRecipe("inherit", {
				...definition,
				props: { text: { type: "string", default: "", omit_if_default: "yes" } },
			}),
		).toThrow("boolean")
	})
	it("validates omitted optional target arguments while retaining required argument checks", async () => {
		const recipe = validateRecipe("inherit", {
			...definition,
			props: { text: { type: "string", default: null, omit_if_default: true } },
			tool_call_args: { text: "$props.text" },
		})
		expect(() => validateRecipeTarget(recipe, [target])).toThrow("required")
		validateRecipeTarget(recipe, [
			{
				...target,
				function: {
					...target.function,
					parameters: { type: "object", properties: { text: { type: "string" } } },
				},
			},
		])
		const store = new ShortcodeStore(mkdtempSync(join(tmpdir(), "shortcode-inherit-")))
		await store.save("inherit", { ...recipe, tool_call_args: { text: "$content" } })
		expect(loadShortcodeSnapshot([target], store).instructions).toContain("default omits mapped arguments")
	})
	it("rejects invalid recipes before runtime rather than asking Clara to supply required props", () => {
		expect(() => validateRecipe("note", { ...definition, props: { style: { type: "string" } } })).toThrow("default")
		expect(() =>
			validateRecipe("note", {
				...definition,
				props: { style: { type: "string", default: "wrong", valid_options: ["warm"] } },
			}),
		).toThrow("default")
		expect(() => validateRecipe("note", { ...definition, tool_call_args: { text: "$props.missing" } })).toThrow(
			"reference",
		)
		expect(() => validateRecipe("think", definition)).toThrow("reserved")
		expect(() => validateRecipe("../escape", definition)).toThrow()
		expect(() => validateRecipe("note", { ...definition, playbook: "also" })).toThrow("exactly one")
	})
	it("checks target availability, required args, unknown args and literal types", () => {
		validateRecipeTarget(snapshot().recipe, [target])
		expect(() => validateRecipeTarget(snapshot().recipe, [])).toThrow("unavailable")
		expect(() =>
			validateRecipeTarget(validateRecipe("note", { ...definition, tool_call_args: {} }), [target]),
		).toThrow("required")
		expect(() =>
			validateRecipeTarget(validateRecipe("note", { ...definition, tool_call_args: { text: 1 } }), [target]),
		).toThrow("type")
		expect(() =>
			validateRecipeTarget(validateRecipe("note", { ...definition, tool_call_args: { text: "ok", typo: 1 } }), [
				target,
			]),
		).toThrow("not accepted")
	})
})

describe("Clara-owned JSON source of truth", () => {
	let store: ShortcodeStore
	beforeEach(() => {
		store = new ShortcodeStore(mkdtempSync(join(tmpdir(), "shortcode-test-")))
	})
	it("reads direct JSON file edits on each generation, isolates invalid recipes and fixes snapshot versions", () => {
		writeFileSync(join(store.directory, "note.json"), JSON.stringify(definition))
		const first = loadShortcodeSnapshot([target], store)
		expect(first.recipes).toHaveLength(1)
		expect(first.instructions).toContain("<note>your content</note>")
		expect(first.instructions).toContain('default="warm"')
		expect(first.managementAvailable).toBe(false)
		writeFileSync(
			join(store.directory, "note.json"),
			JSON.stringify({ ...definition, description: "New definition" }),
		)
		writeFileSync(join(store.directory, "broken.json"), "{")
		const next = loadShortcodeSnapshot([target], store)
		expect(next.recipes[0].revision).not.toBe(first.recipes[0].revision)
		expect(first.recipes[0].recipe.description).toBe("Save a private state")
		expect(next.errors.join("\n")).toContain("broken.json")
		expect(loadShortcodeSnapshot([], store).recipes).toEqual([])
	})
	it("supports reversible edits/deletion, concurrency checks and private files", async () => {
		const first = await store.save("note", definition, "missing")
		expect(statSync(join(store.directory, "note.json")).mode & 0o777).toBe(0o600)
		const next = await store.save("note", { ...definition, enabled: false }, first.revision)
		await expect(store.save("note", definition, first.revision)).rejects.toThrow("changed")
		expect(loadShortcodeSnapshot([target], store).recipes).toEqual([])
		expect(store.history("note")).toContain(first.revision)
		await store.delete("note", next.revision)
		expect(store.list().items).toEqual([])
		const restored = await store.save("note", store.historical("note", first.revision), "missing")
		expect(restored.recipe.enabled).toBe(true)
		expect(() => store.historical("note", "../../escape")).toThrow("revision")
	})
})
