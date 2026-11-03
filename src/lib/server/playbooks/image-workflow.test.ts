import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"
let cwd: string
beforeEach(() => {
	cwd = mkdtempSync(join(tmpdir(), "clara-image-workflow-"))
})
afterEach(() => rmSync(cwd, { recursive: true, force: true }))
const script = resolve("data/playbooks/generate-clara-image/files.mjs")
function call(operation: string, env: Record<string, unknown>) {
	return JSON.parse(
		execFileSync(process.execPath, [script], {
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
it("replays frozen adapter strengths instead of today's catalog", () => {
	const adapters = [{ id: "backshots", filename: "krea2_backshots_v1.safetensors", strength: 0.4 }]
	const { result } = compose({ prompt: "Scene", adapters: ["backshots"], adapter_settings: adapters })
	expect(result.adapters).toEqual(adapters)
	expect((result.parameters as Record<string, unknown>).adapters).toEqual(adapters)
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
