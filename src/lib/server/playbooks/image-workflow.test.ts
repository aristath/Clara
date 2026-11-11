import { runNativeHelper } from "./javascript-test-helper"
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, copyFileSync, cpSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"
let cwd: string
beforeEach(() => {
	cwd = mkdtempSync(join(tmpdir(), "clara-image-workflow-"))
})
afterEach(() => rmSync(cwd, { recursive: true, force: true }))
const definitionDir = resolve("data/playbooks/generate-clara-image")
function call(operation: string, env: Record<string, unknown>, directory = definitionDir) {
	return JSON.parse(
		runNativeHelper("image", directory, cwd, {
			...process.env,
			OPERATION: operation,
			...Object.fromEntries(
				Object.entries(env).map(([key, value]) => [
					key,
					typeof value === "string" ? value : JSON.stringify(value),
				]),
			),
		}),
	) as Record<string, unknown>
}
function compose(input: Record<string, unknown>, source: unknown = null) {
	const request = call("prepare", input)
	return {
		request,
		result: call("compose", { REQUEST: request, IMAGE_SOURCE: source, RUN_ID: "run" }),
	}
}
it("uses the supplied prompt without automatic appearance text", () => {
	const { request, result } = compose({ prompt: "A scene", presets: [] })
	expect(request).not.toHaveProperty("entities")
	expect(result).toMatchObject({ prompt: "A scene" })
	expect(result.parameters).not.toHaveProperty("identities")
})
it("preserves the supplied description and an ordered combination of adapters", () => {
	const description = "  Exact appearance.\nUnchanged.  "
	const { result } = compose({
		prompt: description + "\n\nScene",
		adapters: [
			{ id: "retroanime", strength: "0.4" },
			{ id: "realism-engine", strength: 0.6 },
			{ id: "darkbrush", strength: 0.3 },
		],
	})
	expect(result).toMatchObject({
		prompt: description + "\n\nScene\n\nPurple retro anime style\n\nmonochrome ink wash style",
		width: 1344,
		height: 768,
		steps: 8,
		guidance: 1,
		adapters: [
			{ id: "retroanime", strength: 0.4 },
			{ id: "realism-engine", strength: 0.6 },
			{ id: "darkbrush", strength: 0.3 },
		],
	})
	expect(
		compose({ prompt: "Scene\n\nPurple retro anime style", adapters: [{ id: "retroanime" }] }).result.prompt,
	).toBe("Scene\n\nPurple retro anime style")
})
it("derives edit sizing while keeping styles independent of ReID", () => {
	const { request, result } = compose(
		{
			operation: "edit",
			instruction: "Blue shirt",
			input_path: "owned",
			adapters: [
				{ id: "retroanime", strength: 0.7 },
				{ id: "darkbrush", strength: 0.4 },
			],
		},
		{ path: "/owned.png", width: 1800, height: 1200 },
	)
	expect(request).not.toHaveProperty("entities")
	expect(result).toMatchObject({
		operation: "edit",
		input_path: "/owned.png",
		width: 1024,
		height: 672,
		reid_strength: 1,
		adapters: [
			{ id: "retroanime", strength: 0.7 },
			{ id: "darkbrush", strength: 0.4 },
		],
	})

})
it("uses configured defaults and respects explicit empty or zero-strength selections", () => {
	expect(compose({ prompt: "Scene" }).result).toMatchObject({
		adapters: [
			{ id: "realism-engine", strength: 0.8 },
			{ id: "softwatercolor", strength: 1 },
		],
		parameters: { presets: [{ id: "watercolor" }] },
	})
	expect(compose({ prompt: "Scene", presets: [{ id: "watercolor", strength: 0.6 }] }).result).toMatchObject({
		adapters: [
			{ id: "realism-engine", strength: 0.8 },
			{ id: "softwatercolor", strength: 0.6 },
		],
	})
	expect(compose({ prompt: "Scene", adapters: [] }).result).toMatchObject({ prompt: "Scene", adapters: [] })
	expect(compose({ prompt: "Scene", adapters: [{ id: "retroanime", strength: 0 }] }).result).toMatchObject({
		prompt: "Scene",
		adapters: [],
	})
	expect(compose({ prompt: "Scene", adapters: [{ id: "retroanime", strength: 0 }] }).result.parameters).toMatchObject(
		{ adapters: [{ id: "retroanime", strength: 0 }], styles: [] },
	)
})
it.each(["krea-kreanima-v2", "krea-kreation-v4"])("uses the default preset with %s too", (model) => {
	expect(compose({ prompt: "Scene", model }).result).toMatchObject({
		adapters: [
			{ id: "realism-engine", strength: 0.8 },
			{ id: "softwatercolor", strength: 1 },
		],
		parameters: { presets: [{ id: "watercolor" }] },
	})
})
it("resolves presets, applies only their adjustable strength, and adds keywords once", () => {
	const { result } = compose({
		prompt: "Scene\n\nArt Deco watercolor style",
		presets: [{ id: "watercolor", strength: "0.7" }],
	})
	expect(result).toMatchObject({
		prompt: "Scene\n\nArt Deco watercolor style",
		adapters: [
			{ id: "realism-engine", strength: 0.8 },
			{ id: "softwatercolor", strength: 0.7 },
		],
		parameters: { presets: [{ id: "watercolor", strength: 0.7 }] },
	})
	expect(compose({ prompt: "Scene", presets: [{ id: "cel-anime" }] }).result).toMatchObject({
		prompt: "Scene\n\nPurple retro anime style",
		adapters: [{ id: "retroanime", strength: 1 }],
	})
	expect(compose({ prompt: "Scene", presets: [{ id: "watercolor", strength: 0 }] }).result).toMatchObject({
		prompt: "Scene",
		adapters: [{ id: "realism-engine", strength: 0.8 }],
	})
})
it("uses presets for edits and freezes their definitions for queued work and regeneration", () => {
	const folder = join(cwd, "presets")
	cpSync(resolve("data/playbooks/generate-clara-image"), folder, { recursive: true })
	const entry = folder
	const request = call(
		"prepare",
		{
			operation: "edit",
			instruction: "Blue shirt",
			input_path: "owned",
			presets: [{ id: "cel-anime", strength: 0.6 }],
		},
		entry,
	)
	writeFileSync(join(folder, "presets.json"), "[]")
	writeFileSync(join(folder, "adapters.json"), "[]")
	const result = call(
		"compose",
		{
			REQUEST: request,
			IMAGE_SOURCE: { path: "/owned.png", width: 256, height: 256 },
			RUN_ID: "preset",
		},
		entry,
	)
	expect(result).toMatchObject({
		prompt: "Blue shirt\n\nPurple retro anime style",
		adapters: [{ id: "retroanime", strength: 0.6 }],
	})
	const generation = (result.parameters as Record<string, unknown>).image_generation
	expect(
		compose({ operation: "edit", instruction: "Ignored", input_path: "owned", image_generation: generation })
			.result,
	).toMatchObject({ prompt: result.prompt, adapters: result.adapters })
})
it.each([
	["krea", "krea2_moody_v3_fp8.safetensors"],
	["krea-2-turbo-original-fp8", "krea2_turbo_fp8_scaled.safetensors"],
	["krea2", "lusty_krea2_q8_0.gguf"],
	["krea-wild", "wild_krea2_turbo_q8_0.gguf"],
])("selects %s without changing the adapter choice", (model, filename) => {
	expect(compose({ prompt: "Teapot", model, adapters: [] }).result).toMatchObject({ model: filename, adapters: [] })
})
it.each(["generate", "edit"])("accepts strengths above two for %s", (operation) => {
	const { result } = compose(
		{
			operation,
			prompt: "Scene",
			instruction: "Blue shirt",
			input_path: "owned",
			presets: [{ id: "watercolor", strength: "3.5" }],
			reid_strength: 4.25,
		},
		operation === "edit" ? { path: "/owned.png", width: 1024, height: 1024 } : null,
	)
	expect(result).toMatchObject({
		adapters: [
			{ id: "realism-engine", strength: 0.8 },
			{ id: "softwatercolor", strength: 3.5 },
		],
	})
	if (operation === "edit") expect(result.reid_strength).toBe(4.25)
	expect(compose({ prompt: "Scene", adapters: [{ id: "retroanime", strength: "4.25" }] }).result).toMatchObject({
		adapters: [{ id: "retroanime", strength: 4.25 }],
	})
})
it("replays the complete saved pipeline after today's config and adapter choices change", () => {
	const first = compose({ prompt: "Scene", adapters: [{ id: "realism-engine" }, { id: "retroanime" }] }).result
	const generation = (first.parameters as Record<string, unknown>).image_generation
	const replay = compose({ prompt: "Scene", adapters: [], image_generation: generation }).result
	expect(replay.adapters).toEqual(first.adapters)
	expect(replay.prompt).toEqual(first.prompt)
	expect(replay.pipeline).toEqual(first.pipeline)
})

it.each([
	{ width: 1000 },
	{ width: 4128 },
	{ steps: 0 },
	{ seed: -2 },
	{ guidance: -1 },
	{ model: "missing" },
	{ adapters: [{ id: "missing" }] },
	{ adapters: [{ id: "retroanime", strength: -1 }] },
	{ adapters: "realism-engine" },
	{ model: "qwen-image-2.1" },
])("rejects unusable settings before rendering: %j", (input) => {
	expect(() => compose({ prompt: "Scene", ...input })).toThrow()
})
it("preserves appearance details supplied in the prompt", () => {
	const prompt = "Saved appearance.\n\nScene"
	expect(compose({ prompt, presets: [] }).result.prompt).toBe(prompt)
})

it("selects a different implementation entirely through playbook files", () => {
	const folder = join(cwd, "playbook")
	mkdirSync(folder)
	copyFileSync(resolve("data/playbooks/generate-clara-image/tools.json"), join(folder, "tools.json"))
	writeFileSync(
		join(folder, "recipe.json"),
		JSON.stringify({
			default_model: "fixture",
			models: { fixture: { name: "Fixture", pipeline: "fixture" } },
			pipelines: {
				fixture: {
					prepare: "prepare.mjs",
					render: "render.mjs",
					config: "fixture.json",
					files: ["prepare.mjs", "render.mjs", "fixture.json"],
				},
			},
		}),
	)
	writeFileSync(
		join(folder, "fixture.json"),
		JSON.stringify({ operations: ["generate"], properties: { generate: {} }, fields: [], defaults: {} }),
	)
	writeFileSync(
		join(folder, "prepare.mjs"),
		`const request=JSON.parse(process.env.REQUEST);console.log(JSON.stringify({operation:'generate',prompt:request.args.prompt,model_id:'fixture',filename:'fixture.png',alt:'Fixture',parameters:{prompt:request.args.prompt}}))`,
	)
	writeFileSync(
		join(folder, "render.mjs"),
		`import {writeFileSync} from 'node:fs';import {resolve} from 'node:path';writeFileSync('image.png',Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=','base64'));console.log(JSON.stringify({path:resolve('image.png'),mimeType:'image/png',parameters:{implementation:'fixture'}}))`,
	)
	const entry = folder
	const request = call("prepare", { prompt: "Alternate" }, entry)
	const result = call("compose", { REQUEST: request }, entry)
	// Actual frozen custom-script rendering and bytes are covered by
	// TestCustomImagePipelineRendersOriginalPNGAndParameters in helpers/render_test.go.
	expect(result).toMatchObject({ model_id: "fixture", prompt: "Alternate" })
	expect(result).not.toHaveProperty("steps")
	expect(result).not.toHaveProperty("adapters")
})

it("keeps queued preparation bound to its frozen scripts and definitions", () => {
	const folder = join(cwd, "editable")
	cpSync(resolve("data/playbooks/generate-clara-image"), folder, { recursive: true })
	const entry = folder
	const request = call("prepare", { prompt: "Frozen scene", adapters: [] }, entry)
	const recipe = JSON.parse(readFileSync(join(folder, "recipe.json"), "utf8")) as {
		models: Record<string, { steps: number }>
		pipelines: Record<string, { prepare: string }>
	}
	writeFileSync(join(folder, "changed.mjs"), "throw new Error('Changed implementation')")
	recipe.pipelines.krea2.prepare = "changed.mjs"
	recipe.models.krea.steps = 31
	writeFileSync(join(folder, "recipe.json"), JSON.stringify(recipe))
	const result = call("compose", { REQUEST: request, RUN_ID: "queued" }, entry)
	expect(result).toMatchObject({ prompt: "Frozen scene", steps: 8 })
})

it("preserves source identity on regeneration", () => {
	const first = compose(
		{ operation: "edit", instruction: "Blue shirt", input_path: "owned" },
		{
			path: "/owned.png",
			width: 256,
			height: 256,
			sha256: "original-source",
		},
	).result
	const generation = (first.parameters as Record<string, unknown>).image_generation
	const replay = compose(
		{ operation: "edit", instruction: "Blue shirt", input_path: "owned", image_generation: generation },
		{ path: "/owned.png", width: 256, height: 256, sha256: "changed-source" },
	).result
	expect(first.source_sha256).toBe("original-source")
	expect(replay.source_sha256).toBe("original-source")
	expect(replay.adapters).toEqual(first.adapters)
})

it("freezes only selected definitions and weights from a large editable catalog", () => {
	const folder = join(cwd, "large")
	cpSync(resolve("data/playbooks/generate-clara-image"), folder, { recursive: true })
	const entries = JSON.parse(readFileSync(join(folder, "adapters.json"), "utf8")) as Record<string, unknown>[]
	const config = JSON.parse(readFileSync(join(folder, "krea2.json"), "utf8")) as { weights: Record<string, string> }
	for (let i = 0; i < 5000; i++) {
		entries.push({
			id: `test-${i}`,
			name: `Test ${i}`,
			kind: "style",
			pipeline: "other",
			tags: ["test"],
			description: "Test metadata",
			filename: `test-${i}.safetensors`,
			strength: 1,
		})
		config.weights[`loras/test-${i}.safetensors`] = "f".repeat(64)
	}
	writeFileSync(join(folder, "adapters.json"), JSON.stringify(entries))
	writeFileSync(join(folder, "krea2.json"), JSON.stringify(config))
	const prepared = call("prepare", { prompt: "Scene" }, folder)
	const pipeline = prepared.pipeline as { sources: Record<string, string> }
	expect(JSON.parse(pipeline.sources["adapters.json"])).toHaveLength(2)
	expect(Object.keys((JSON.parse(pipeline.sources["krea2.json"]) as typeof config).weights)).toHaveLength(5)
	expect(JSON.stringify(prepared).length).toBeLessThan(100000)
	// A selected entry cannot change after preparation, even when its catalog is edited.
	writeFileSync(join(folder, "adapters.json"), "[]")
	expect(call("compose", { REQUEST: prepared, RUN_ID: "large" }, folder)).toMatchObject({
		prompt: "Scene\n\nArt Deco watercolor style",
	})
})

it("honors model-specific defaults and rejects incompatible selections before rendering", () => {
	const folder = join(cwd, "compatible")
	cpSync(resolve("data/playbooks/generate-clara-image"), folder, { recursive: true })
	const recipe = JSON.parse(readFileSync(join(folder, "recipe.json"), "utf8")) as {
		models: Record<string, { adapters?: { id: string; strength: number }[] }>
	}
	recipe.models.krea.adapters = [{ id: "darkbrush", strength: 0.6 }]
	writeFileSync(join(folder, "recipe.json"), JSON.stringify(recipe))
	const catalog = JSON.parse(readFileSync(join(folder, "adapters.json"), "utf8")) as {
		id: string
		models?: string[]
	}[]
	catalog.find((entry) => entry.id === "darkbrush")!.models = ["krea"]
	writeFileSync(join(folder, "adapters.json"), JSON.stringify(catalog))
	const request = call("prepare", { prompt: "Scene" }, folder)
	expect(call("compose", { REQUEST: request, RUN_ID: "model" }, folder)).toMatchObject({
		adapters: [{ id: "darkbrush", strength: 0.6 }],
	})
	expect(() =>
		call("prepare", { prompt: "Scene", model: "krea2", adapters: [{ id: "darkbrush" }] }, folder),
	).toThrow("incompatible")
})

it("combines style, content and scene presets, loading shared adapters once with the later strength", () => {
	const folder = join(cwd, "combinations")
	cpSync(resolve("data/playbooks/generate-clara-image"), folder, { recursive: true })
	const file = join(folder, "presets.json")
	const presets = JSON.parse(readFileSync(file, "utf8")) as unknown[]
	presets.push(
		{
			id: "detail",
			kind: "content",
			adapters: [{ id: "realism-engine", strength: 0.4 }],
			keywords: ["fine detail"],
			strength_adapter: "realism-engine",
		},
		{
			id: "evening",
			kind: "scene",
			adapters: [
				{ id: "retroanime", strength: 0.5 },
				{ id: "realism-engine", strength: 0.3 },
			],
			keywords: ["evening light", "fine detail"],
			strength_adapter: "retroanime",
		},
	)
	writeFileSync(file, JSON.stringify(presets))
	const entry = folder
	const prepared = call(
		"prepare",
		{
			prompt: "Scene",
			presets: [
				{ id: "watercolor", strength: 0.7 },
				{ id: "detail", strength: 0.9 },
				{ id: "evening", strength: 0.6 },
			],
		},
		entry,
	)
	const sources = (prepared.pipeline as { sources: Record<string, string> }).sources
	expect(JSON.parse(sources["adapters.json"])).toHaveLength(3)
	expect(JSON.parse(sources["presets.json"])).toHaveLength(3)
	writeFileSync(file, "[]")
	const result = call("compose", { REQUEST: prepared, RUN_ID: "combination" }, entry)
	expect(result).toMatchObject({
		adapters: [
			{ id: "softwatercolor", strength: 0.7 },
			{ id: "retroanime", strength: 0.6 },
			{ id: "realism-engine", strength: 0.3 },
		],
	})
	const prompt = result.prompt as string
	for (const word of ["Art Deco watercolor style", "Purple retro anime style", "fine detail", "evening light"])
		expect(prompt.split(word)).toHaveLength(2)
	expect(compose({ prompt: "Scene", presets: [] }).result).toMatchObject({ adapters: [], prompt: "Scene" })
})

it("accepts override-only presets and adapters", () => {
	const folder = join(cwd, "private-overrides")
	cpSync(resolve("data/playbooks/generate-clara-image"), folder, { recursive: true })
	const adapters = JSON.parse(readFileSync(join(folder, "adapters.json"), "utf8")) as {
		id: string
		tags?: string[]
	}[]
	const privateAdapter = {
		id: "private-extra",
		name: "Private test entry",
		filename: "private_extra.safetensors",
		strength: 1,
		kind: "content",
	}
	adapters.push(privateAdapter)
	writeFileSync(join(folder, "adapters.json"), JSON.stringify(adapters))
	writeFileSync(
		join(folder, "presets.json"),
		JSON.stringify([
			{
				id: "private-combination",
				kind: "scene",
				adapters: [{ id: "private-extra", strength: 0.6 }],
				strength_adapter: "private-extra",
				keywords: ["custom scene"],
			},
		]),
	)
	const entry = folder
	const request = call("prepare", { prompt: "Scene", presets: [{ id: "private-combination", strength: 0.8 }] }, entry)
	expect(call("compose", { REQUEST: request, RUN_ID: "override" }, entry)).toMatchObject({
		prompt: "Scene\n\ncustom scene",
		adapters: [{ id: "private-extra", strength: 0.8 }],
	})
})

it.each([
	["landscape", 1344, 768],
	["portrait", 768, 1344],
	["square", 1024, 1024],
	[" Portrait ", 768, 1344],
])("resolves generation orientation %s without numeric model arguments", (orientation, width, height) => {
	const { result } = compose({ prompt: "Scene", orientation, presets: [{ id: "watercolor", strength: 0.7 }] })
	expect(result).toMatchObject({
		width,
		height,
		adapters: [
			{ id: "realism-engine", strength: 0.8 },
			{ id: "softwatercolor", strength: 0.7 },
		],
	})
})

it("reads orientation sizes and their default from editable frozen JSON", () => {
	const folder = join(cwd, "orientation-config")
	cpSync(resolve("data/playbooks/generate-clara-image"), folder, { recursive: true })
	const file = join(folder, "krea2.json")
	const config = JSON.parse(readFileSync(file, "utf8")) as {
		defaults: { orientation: string }
		orientations: Record<string, { width: number; height: number }>
	}
	config.defaults.orientation = "portrait"
	config.orientations.portrait = { width: 800, height: 1280 }
	writeFileSync(file, JSON.stringify(config))
	const request = call("prepare", { prompt: "Scene" }, folder)
	config.orientations.portrait = { width: 768, height: 1344 }
	writeFileSync(file, JSON.stringify(config))
	const result = call("compose", { REQUEST: request, RUN_ID: "orientation" }, folder)
	expect(result).toMatchObject({ width: 800, height: 1280 })
	const restored = call("compose", { REQUEST: { ...request, saved: result }, RUN_ID: "again" }, folder)
	expect(restored).toMatchObject({ width: 800, height: 1280 })
})

it("keeps numeric manual controls available alongside generation orientations", () => {
	expect(compose({ prompt: "Scene", orientation: "portrait", width: 960, height: 640 }).result).toMatchObject({
		width: 960,
		height: 640,
	})
})

it("locks required adapters through empty selections, presets, edits and strength overrides", () => {
	const folder = join(cwd, "required")
	cpSync(definitionDir, folder, { recursive: true })
	const file = join(folder, "adapters.json")
	const entries = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>[]
	entries.push({
		id: "required-example",
		name: "Required example",
		pipeline: "krea2",
		models: ["krea"],
		kind: "content",
		filename: "required-example.safetensors",
		strength: 1,
		always_load: true,
		triggers: [],
	})
	writeFileSync(file, JSON.stringify(entries))
	const configFile = join(folder, "krea2.json")
	const config = JSON.parse(readFileSync(configFile, "utf8")) as { weights: Record<string, string> }
	config.weights["loras/required-example.safetensors"] = "f".repeat(64)
	writeFileSync(configFile, JSON.stringify(config))
	for (const operation of ["generate", "edit"]) {
		for (const choices of [
			{ adapters: [] },
			{ presets: [] },
			{ presets: [{ id: "watercolor", strength: 0 }] },
			{ adapters: [{ id: "required-example", strength: 0 }] },
			{ adapters: [{ id: "required-example", strength: 4 }] },
		]) {
			const request = call(
				"prepare",
				{ operation, prompt: "A landscape", instruction: "A landscape", input_path: "owned", ...choices },
				folder,
			)
			const result = call(
				"compose",
				{ REQUEST: request, IMAGE_SOURCE: { path: "/owned.png", width: 512, height: 512 }, RUN_ID: "locked" },
				folder,
			)
			expect(
				(result.adapters as { id: string; strength: number }[]).filter((a) => a.id === "required-example"),
			).toEqual([expect.objectContaining({ id: "required-example", strength: 1, always_load: true })])
			expect((result.prompt as string).startsWith("A landscape")).toBe(true)
		}
	}
	const other = call("prepare", { model: "krea2", prompt: "A landscape", adapters: [] }, folder)
	expect(call("compose", { REQUEST: other, RUN_ID: "other" }, folder).adapters).toEqual([])
})

it("adds current required adapters to an older saved recipe and freezes the new request", () => {
	const first = compose({ prompt: "A landscape", adapters: [] }).result
	const generation = (first.parameters as Record<string, unknown>).image_generation
	const folder = join(cwd, "regeneration")
	cpSync(definitionDir, folder, { recursive: true })
	const file = join(folder, "adapters.json")
	const entries = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>[]
	const required = {
		id: "required-example",
		name: "Required example",
		pipeline: "krea2",
		kind: "content",
		filename: "required-example.safetensors",
		strength: 1,
		always_load: true,
		triggers: ["Example appearance"],
		models: undefined as string[] | undefined,
	}
	entries.push(required)
	writeFileSync(file, JSON.stringify(entries))
	const configFile = join(folder, "krea2.json")
	const config = JSON.parse(readFileSync(configFile, "utf8")) as { weights: Record<string, string> }
	config.weights["loras/required-example.safetensors"] = "f".repeat(64)
	writeFileSync(configFile, JSON.stringify(config))
	const request = call("prepare", { prompt: "A landscape", image_generation: generation }, folder)
	required.strength = 0.25
	writeFileSync(file, JSON.stringify(entries))
	const result = call("compose", { REQUEST: request, RUN_ID: "regenerated" }, folder)
	expect(result.adapters).toEqual([expect.objectContaining({ id: "required-example", strength: 1 })])
	expect(result.prompt).toBe("A landscape\n\nExample appearance")
	expect(result.weights).toHaveProperty("loras/required-example.safetensors", "f".repeat(64))
	expect(first.adapters).toEqual([])
	const next = call("prepare", { prompt: "A landscape", image_generation: generation }, folder)
	expect(call("compose", { REQUEST: next, RUN_ID: "new-request" }, folder).adapters).toEqual([
		expect.objectContaining({ id: "required-example", strength: 0.25 }),
	])
	const other = compose({ model: "krea2", prompt: "A landscape", adapters: [] }).result
	required.models = ["krea2"]
	writeFileSync(file, JSON.stringify(entries))
	const otherGeneration = (other.parameters as Record<string, unknown>).image_generation
	const otherRequest = call("prepare", { prompt: "A landscape", image_generation: otherGeneration }, folder)
	expect(call("compose", { REQUEST: otherRequest, RUN_ID: "other-model" }, folder).adapters).toEqual([
		expect.objectContaining({ id: "required-example", strength: 0.25 }),
	])
})
