import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { PLAYBOOKS_DIR } from "../core/paths"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { readImageRecipe, imageAvailability, imageCatalogValues } from "./image-recipes"
import { imageToolDefinition } from "../playbooks/image-tool-definition"
import { runCommand } from "./shell-exec"
vi.mock("./shell-exec", async (original) => ({
	...(await original<typeof import("./shell-exec")>()),
	runCommand: vi.fn(),
}))
vi.mock("../playbooks/definitions", () => ({ getPlaybookByName: () => ({ playbookDir: "/playbook" }) }))
const files = vi.hoisted(() => new Map<string, string>())
vi.mock("../playbooks/folder-files", () => ({
	readFolderPlaybookFile: (_id: string, file: string) => {
		const content = files.get(file)
		if (content === undefined) throw new Error(`Missing ${file}`)
		return { content }
	},
}))
const imageFolder = join(PLAYBOOKS_DIR, "generate-clara-image")
const putRaw = (file: string, content: string) => {
	files.set(file, content)
	writeFileSync(join(imageFolder, file), content)
}
const put = (file: string, value: unknown) => putRaw(file, JSON.stringify(value))
afterEach(async () => {
	const { deletePlaybook } =
		await vi.importActual<typeof import("../playbooks/definitions")>("../playbooks/definitions")
	deletePlaybook("generate-clara-image")
	rmSync(imageFolder, { recursive: true, force: true })
})
beforeEach(() => {
	files.clear()
	mkdirSync(imageFolder, { recursive: true })
	putRaw("playbook.js", "// Controlled recipe fixture.\n")
	put("recipe.json", {
		default_model: "sketch",
		default_subjects: [],
		models: { sketch: { name: "Sketch", pipeline: "drawing", brush: "soft" } },
		pipelines: { drawing: { prepare: "prepare.sh", render: "render.sh", config: "drawing.json", files: [] } },
	})
	put("drawing.json", {
		operations: ["generate", "edit"],
		defaults: { brush: "soft" },
		fields: [{ key: "brush", label: "Brush", catalog: "brushes.json" }],
		properties: { generate: { brush: { type: "string" } }, edit: { brush: { type: "string" } } },
	})
	put("brushes.json", [{ id: "soft", name: "Soft brush" }])
	put(
		"tools.json",
		Object.fromEntries(
			["generate_image", "edit_image"].map((name) => [
				name,
				{
					type: "function",
					function: { name, parameters: { type: "object", properties: { model: { type: "string" } } } },
				},
			]),
		),
	)
})
it("derives model labels and arbitrary pipeline controls from editable definitions", () => {
	expect(readImageRecipe().models).toMatchObject([
		{
			id: "sketch",
			name: "Sketch",
			defaults: { brush: "soft" },
			fields: [
				{
					key: "brush",
					label: "Brush",
					type: "string",
					options: ["soft"],
					optionLabels: { soft: "Soft brush" },
				},
			],
		},
	])
	const tool = imageToolDefinition("generate_image")
	expect(tool).toMatchObject({
		function: { parameters: { properties: { model: { enum: ["sketch"] }, brush: { enum: ["soft"] } } } },
	})
	put("brushes.json", [{ id: "new", name: "New brush" }])
	expect(imageToolDefinition("edit_image")).toMatchObject({
		function: { parameters: { properties: { brush: { enum: ["new"] } } } },
	})
})
it("keeps healthy definitions usable when another pipeline is damaged", () => {
	const recipe = JSON.parse(files.get("recipe.json")!) as ReturnType<typeof readImageRecipe>["recipe"]
	recipe.models.broken = { name: "Broken", pipeline: "damaged" }
	recipe.pipelines.damaged = { config: "damaged.json", prepare: "prepare.sh", render: "render.sh", files: [] }
	put("recipe.json", recipe)
	putRaw("damaged.json", "damaged")
	const catalog = readImageRecipe()
	expect(catalog.models.find((model) => model.id === "sketch")?.fields).toHaveLength(1)
	expect(catalog.models.find((model) => model.id === "broken")?.available).toBe(false)
	expect(catalog.warnings[0]).toContain("damaged")
	expect(imageToolDefinition("generate_image")).toMatchObject({
		function: { parameters: { properties: { model: { enum: ["sketch"] } } } },
	})
})
it("retains a damaged model visibly unavailable instead of treating unreadable choices as empty", () => {
	putRaw("brushes.json", "damaged")
	const catalog = readImageRecipe()
	expect(catalog.models).toMatchObject([{ id: "sketch", available: false }])
	expect(catalog.warnings[0]).toContain("sketch")
})

it("normalizes equivalent numeric and boolean defaults using the tool schema", () => {
	put("drawing.json", {
		operations: ["generate"],
		defaults: { passes: "3", enabled: "false" },
		fields: [
			{ key: "passes", label: "Passes", min: "1" },
			{ key: "enabled", label: "Enabled" },
		],
		properties: { generate: { passes: { type: "integer" }, enabled: { type: "boolean" } } },
	})
	expect(readImageRecipe().models[0]).toMatchObject({
		defaults: { passes: 3, enabled: false },
		fields: [{ min: 1 }, { key: "enabled" }],
	})
})

it("isolates readiness failures so another pipeline can still report ready", async () => {
	const catalog = readImageRecipe()
	catalog.pipelines.drawing.describe = "bad.sh"
	catalog.pipelines.healthy = { ...catalog.pipelines.drawing, describe: "ready.sh" }
	vi.mocked(runCommand)
		.mockRejectedValueOnce(new Error("Broken readiness script"))
		.mockResolvedValueOnce({ exitCode: 0, stdout: '{"other":true}', stderr: "" } as Awaited<
			ReturnType<typeof runCommand>
		>)
	expect(await imageAvailability(catalog)).toEqual({ other: true })
	expect(catalog.warnings).toEqual([expect.stringContaining("drawing availability")])
})

it("keeps large ordered catalog choices out of tool enums and filters incompatible entries", () => {
	put("drawing.json", {
		operations: ["generate"],
		defaults: { brushes: [{ id: "soft" }] },
		fields: [{ key: "brushes", label: "Brushes", catalog: "brushes.json" }],
		properties: {
			generate: {
				brushes: {
					type: "array",
					items: {
						type: "object",
						properties: { id: { type: "string" }, strength: { type: "number", minimum: 0, maximum: 2 } },
					},
				},
			},
		},
	})
	put("brushes.json", [
		{ id: "soft", name: "Soft", tags: ["pencil"], description: "Soft pencil", strength: 0.7, pipeline: "drawing" },
		{ id: "other", name: "Other", pipeline: "elsewhere", strength: 1 },
	])
	expect(readImageRecipe().models[0]).toMatchObject({
		fields: [{ choices: [{ id: "soft", strength: 0.7, tags: ["pencil"] }], min: 0, max: 2 }],
	})
	const definition = imageToolDefinition("generate_image")
	expect(JSON.stringify(definition)).not.toContain('"soft"')
	expect(definition).toMatchObject({
		function: {
			parameters: {
				properties: { brushes: { items: { properties: { strength: { minimum: 0, maximum: 2 } } } } },
			},
		},
	})
})

it("keeps arbitrary manual controls out of model-facing context values", () => {
	put("brushes.json", [{ id: "raw-brush", name: "Raw brush", triggers: ["hidden trigger"] }])
	expect(imageCatalogValues()).toMatchObject({
		IMAGE_MODELS: "sketch | Sketch",
		IMAGE_DEFAULT_MODEL: "sketch",
		IMAGE_STYLE_PRESETS: "",
		IMAGE_CONTENT_PRESETS: "",
		IMAGE_SCENE_PRESETS: "",
	})
	expect(JSON.stringify(imageCatalogValues())).not.toContain("raw-brush")
})

it("keeps healthy model data available when another pipeline is damaged", () => {
	const recipe = JSON.parse(files.get("recipe.json")!) as ReturnType<typeof readImageRecipe>["recipe"]
	recipe.models.broken = { name: "Broken", pipeline: "broken" }
	recipe.pipelines.broken = { config: "bad.json", prepare: "prepare.sh", render: "render.sh", files: [] }
	put("recipe.json", recipe)
	putRaw("bad.json", "bad")
	const catalog = readImageRecipe()
	expect(catalog.warnings).toEqual([expect.stringContaining("Image pipeline broken needs repair")])
	expect(imageCatalogValues(catalog).IMAGE_MODELS).toBe("sketch | Sketch")
})

it("groups preset combinations while retaining manual adapters only in the editor", () => {
	put("drawing.json", {
		operations: ["generate", "edit"],
		defaults: { presets: [{ id: "watercolor" }] },
		fields: [
			{ key: "presets", label: "Presets", catalog: "presets.json" },
			{ key: "adapters", label: "Adapters", catalog: "brushes.json", agent: false },
		],
		properties: Object.fromEntries(
			["generate", "edit"].map((operation) => [
				operation,
				Object.fromEntries(
					["presets", "adapters"].map((key) => [
						key,
						{
							type: "array",
							items: {
								type: "object",
								properties: {
									id: { type: "string" },
									strength: { type: "number", minimum: 0, maximum: 2 },
								},
							},
						},
					]),
				),
			]),
		),
	})
	put("presets.json", [
		{
			id: "watercolor",
			name: "Watercolor",
			kind: "style",
			description: "Soft watercolor with natural faces.",
			adapters: [{ id: "soft", strength: 0.6 }],
			strength_adapter: "soft",
			keywords: ["hidden phrase"],
		},
		{ id: "anatomy", name: "Anatomy", kind: "content", description: "Anatomy details." },
		{ id: "evening", name: "Evening", kind: "scene", description: "An evening scene." },
	])
	const catalog = readImageRecipe()
	expect(catalog.models[0].fields.find((f) => f.key === "adapters")?.choices).toHaveLength(1)
	expect(catalog.models[0].fields.find((f) => f.key === "presets")?.choices).toMatchObject([
		{ id: "watercolor", kind: "style", strength: 0.6 },
		{ id: "anatomy", kind: "content" },
		{ id: "evening", kind: "scene" },
	])
	const context = imageCatalogValues(catalog)
	expect(context).toEqual({
		IMAGE_AVAILABLE: true,
		IMAGE_MODELS: "sketch | Sketch",
		IMAGE_DEFAULT_MODEL: "sketch",
		IMAGE_DEFAULT_PRESETS: '[{"id":"watercolor"}]',
		IMAGE_STYLE_PRESETS: "watercolor | Soft watercolor with natural faces.",
		IMAGE_CONTENT_PRESETS: "anatomy | Anatomy details.",
		IMAGE_SCENE_PRESETS: "evening | An evening scene.",
	})
	for (const compact of [false, true]) {
		const values = Object.values(imageCatalogValues(catalog, compact)).join("\n")
		for (const hidden of ["soft |", "hidden phrase", "strength_adapter", "Trigger:", "style presets:"])
			expect(values).not.toContain(hidden)
	}
	for (const name of ["generate_image", "edit_image"] as const) {
		const tool = imageToolDefinition(name)
		expect(tool).toMatchObject({
			function: {
				parameters: {
					properties: {
						presets: {
							type: "array",
							items: { properties: { id: { type: "string" }, strength: { minimum: 0, maximum: 2 } } },
						},
					},
				},
			},
		})
		expect(tool.type === "function" && tool.function.parameters?.properties).not.toHaveProperty("adapters")
	}
})

it("hides generation-only properties without hiding manual controls or editing parameters", () => {
	put("tools.json", {
		generate_image: {
			type: "function",
			function: {
				name: "generate_image",
				parameters: { type: "object", properties: { model: { type: "string", agent: false } } },
			},
		},
		edit_image: {
			type: "function",
			function: { name: "edit_image", parameters: { type: "object", properties: { model: { type: "string" } } } },
		},
	})
	put("drawing.json", {
		operations: ["generate", "edit"],
		defaults: { brush: "soft" },
		fields: [{ key: "brush", label: "Brush", catalog: "brushes.json" }],
		properties: { generate: { brush: { type: "string", agent: false } }, edit: { brush: { type: "string" } } },
	})
	const generated = imageToolDefinition("generate_image")
	expect(generated).toMatchObject({ function: { parameters: { properties: {} } } })
	expect(generated.type === "function" && Object.keys(generated.function.parameters?.properties ?? {})).toEqual([])
	expect(imageToolDefinition("edit_image")).toMatchObject({
		function: { parameters: { properties: { model: { enum: ["sketch"] }, brush: { enum: ["soft"] } } } },
	})
	expect(readImageRecipe().models[0].fields[0]).toMatchObject({ key: "brush", options: ["soft"] })
})
