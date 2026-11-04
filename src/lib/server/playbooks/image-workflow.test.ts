import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, copyFileSync, cpSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"
let cwd: string
beforeEach(() => {
	cwd = mkdtempSync(join(tmpdir(), "clara-image-workflow-"))
})
afterEach(() => rmSync(cwd, { recursive: true, force: true }))
const script = resolve("data/playbooks/generate-clara-image/files.mjs")
function call(operation: string, env: Record<string, unknown>, file = script) {
	return JSON.parse(
		execFileSync(process.execPath, [file], {
			cwd,
			env: {
				...process.env,
				OPERATION: operation,
				...Object.fromEntries(
					Object.entries(env).map(([key, value]) => [
						key,
						typeof value === "string" ? value : JSON.stringify(value),
					]),
				),
			},
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		}),
	) as Record<string, unknown>
}
function compose(input: Record<string, unknown>, identities: unknown[] = [], source: unknown = null) {
	const request = call("prepare", input)
	return {
		request,
		result: call("compose", { REQUEST: request, IDENTITIES: identities, IMAGE_SOURCE: source, RUN_ID: "run" }),
	}
}
it("uses Clara by default and permits an explicit scene without identity", () => {
	expect(compose({ prompt: "A scene" }).request.entities).toEqual(["Clara"])
	expect(compose({ prompt: "A scene", entities: [] }).request.entities).toEqual([])
})
it("freezes identities verbatim and appends the selected style once", () => {
	const identities = [{ subject: "Clara", description: "  Exact appearance.\nUnchanged.  " }]
	const { result } = compose({ prompt: "Scene", style: "retroanime" }, identities)
	expect(result).toMatchObject({
		prompt: identities[0].description + "\n\nScene\n\nPurple retro anime style",
		model: "krea2_moody_v3_fp8.safetensors",
		width: 1344,
		height: 768,
		steps: 8,
		guidance: 1,
	})
	expect(compose({ prompt: "Scene\n\nPurple retro anime style", style: "retroanime" }).result.prompt).toBe(
		"Scene\n\nPurple retro anime style",
	)
})
it("derives edit dimensions and classification from its one source without default identity", () => {
	const { request, result } = compose({ operation: "edit", instruction: "Blue shirt", input_path: "owned" }, [], {
		path: "/owned.png",
		width: 1800,
		height: 1200,
		nsfw: true,
	})
	expect(request.entities).toEqual([])
	expect(result).toMatchObject({
		operation: "edit",
		input_path: "/owned.png",
		width: 1024,
		height: 672,
		nsfw: true,
		reid_strength: 1,
	})
	expect(
		compose({ operation: "edit", instruction: "Blue shirt", input_path: "owned", nsfw: false }, [], {
			path: "/owned.png",
			width: 256,
			height: 512,
			nsfw: true,
		}).result.nsfw,
	).toBe(false)
})
it("keeps styling independent of exact adapter selection", () => {
	const empty = compose({ prompt: "Teapot", adapters: [], style: "retroanime" }).result
	expect(empty.adapters).toEqual([])
	expect(empty.style).toMatchObject({ id: "retroanime" })
	const selected = compose({ prompt: "Teapot", adapters: ["backshots"], style: "none", explicit: false }).result
	expect(selected.adapters).toEqual([
		expect.objectContaining({ id: "backshots", filename: "krea2_backshots_v1.safetensors", strength: 1 }),
	])
	expect(selected).not.toHaveProperty("style")
	expect(compose({ prompt: "Scene", style_strength: 0 }).result).not.toHaveProperty("style")
	expect((compose({ prompt: "Scene" }).result.adapters as { id: string }[]).map((a) => a.id)).toEqual([
		"realism-engine",
		"penetration-control",
	])
})
it.each([
	["krea", "krea2_moody_v3_fp8.safetensors"],
	["krea-2-turbo-original-fp8", "krea2_turbo_fp8_scaled.safetensors"],
	["krea-lusty", "lusty_krea2_q8_0.gguf"],
	["krea-wild", "wild_krea2_turbo_q8_0.gguf"],
])("selects %s without changing the adapter choice", (model, filename) => {
	expect(compose({ prompt: "Teapot", model, adapters: [] }).result).toMatchObject({ model: filename, adapters: [] })
})
it("replays the complete saved pipeline after today's config and adapter choices change", () => {
	const first = compose({ prompt: "Scene", adapters: ["backshots"], style: "retroanime" }).result
	const generation = (first.parameters as Record<string, unknown>).image_generation
	const replay = compose({ prompt: "Scene", adapters: [], style: "none", image_generation: generation }).result
	expect(replay.adapters).toEqual(first.adapters)
	expect(replay.style).toEqual(first.style)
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
	{ adapters: ["missing"] },
	{ adapters: "backshots" },
	{ model: "qwen-image-2.1" },
])("rejects unusable settings before rendering: %j", (input) => {
	expect(() => compose({ prompt: "Scene", ...input })).toThrow()
})
it("uses frozen identity inputs for regeneration without looking up today's appearance", () => {
	const identities = [{ subject: "Clara", description: "Saved appearance" }]
	const { request, result } = compose({ prompt: "Scene", identities }, identities)
	expect(request.entities).toEqual([])
	expect(result.prompt).toContain("Saved appearance\n\nScene")
})

it("selects a different implementation entirely through playbook files", async () => {
	const folder = join(cwd, "playbook")
	mkdirSync(folder)
	copyFileSync(script, join(folder, "files.mjs"))
	copyFileSync(resolve("data/playbooks/generate-clara-image/tools.json"), join(folder, "tools.json"))
	writeFileSync(
		join(folder, "recipe.json"),
		JSON.stringify({
			default_model: "fixture",
			default_subjects: [],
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
		`const request=JSON.parse(process.env.REQUEST);console.log(JSON.stringify({operation:'generate',prompt:request.args.prompt,model_id:'fixture',filename:'fixture.png',alt:'Fixture',nsfw:false,parameters:{prompt:request.args.prompt}}))`,
	)
	writeFileSync(
		join(folder, "render.mjs"),
		`import {writeFileSync} from 'node:fs';import {resolve} from 'node:path';writeFileSync('image.png',Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=','base64'));console.log(JSON.stringify({path:resolve('image.png'),mimeType:'image/png',parameters:{implementation:'fixture'}}))`,
	)
	const entry = join(folder, "files.mjs")
	const request = call("prepare", { prompt: "Alternate" }, entry)
	const result = call("compose", { REQUEST: request, IDENTITIES: [] }, entry)
	const { generateImage } = await import("../integrations/imagegen")
	const output = await generateImage(result as unknown as Parameters<typeof generateImage>[0], {
		directory: join(cwd, "render"),
		signal: new AbortController().signal,
	})
	expect(output.parameters).toEqual({ implementation: "fixture" })
	expect(readFileSync(output.path).subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
	expect(result).not.toHaveProperty("steps")
	expect(result).not.toHaveProperty("adapters")
})

it("keeps queued preparation bound to its frozen scripts and definitions", () => {
	const folder = join(cwd, "editable")
	cpSync(resolve("data/playbooks/generate-clara-image"), folder, { recursive: true })
	const entry = join(folder, "files.mjs")
	const request = call("prepare", { prompt: "Frozen scene", style: "none" }, entry)
	writeFileSync(join(folder, "krea2.mjs"), "throw new Error('Changed implementation')")
	const recipe = JSON.parse(readFileSync(join(folder, "recipe.json"), "utf8")) as {
		models: Record<string, { steps: number }>
	}
	recipe.models.krea.steps = 31
	writeFileSync(join(folder, "recipe.json"), JSON.stringify(recipe))
	const result = call("compose", { REQUEST: request, IDENTITIES: [], RUN_ID: "queued" }, entry)
	expect(result).toMatchObject({ prompt: "Frozen scene", steps: 8 })
})

it("preserves source identity and allows current NSFW classification on regeneration", () => {
	const first = compose({ operation: "edit", instruction: "Blue shirt", input_path: "owned", nsfw: false }, [], {
		path: "/owned.png",
		width: 256,
		height: 256,
		nsfw: false,
		sha256: "original-source",
	}).result
	const generation = (first.parameters as Record<string, unknown>).image_generation
	const replay = compose(
		{ operation: "edit", instruction: "Blue shirt", input_path: "owned", nsfw: true, image_generation: generation },
		[],
		{ path: "/owned.png", width: 256, height: 256, nsfw: true, sha256: "changed-source" },
	).result
	expect(first.source_sha256).toBe("original-source")
	expect(replay.source_sha256).toBe("original-source")
	expect(replay.nsfw).toBe(true)
	expect((replay.parameters as Record<string, unknown>).nsfw).toBe(true)
	expect(replay.adapters).toEqual(first.adapters)
})
