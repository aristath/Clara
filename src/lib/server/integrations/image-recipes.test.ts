import { beforeEach, expect, it, vi } from "vitest"
import { readImageRecipe, imageAvailability } from "./image-recipes"
import { imageToolDefinition } from "../playbooks/image-tool-definition"
import { runCommand } from "./shell-exec"
vi.mock("./shell-exec", () => ({ runCommand: vi.fn() }))
vi.mock("../playbooks/definitions", () => ({ getPlaybookByName: () => ({ playbookDir: "/playbook" }) }))
const files = vi.hoisted(() => new Map<string, string>())
vi.mock("../playbooks/folder-files", () => ({
	readFolderPlaybookFile: (_id: string, file: string) => {
		const content = files.get(file)
		if (content === undefined) throw new Error(`Missing ${file}`)
		return { content }
	},
}))
const put = (file: string, value: unknown) => files.set(file, JSON.stringify(value))
beforeEach(() => {
	files.clear()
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
	files.set("damaged.json", "damaged")
	const catalog = readImageRecipe()
	expect(catalog.models.find((model) => model.id === "sketch")?.fields).toHaveLength(1)
	expect(catalog.models.find((model) => model.id === "broken")?.available).toBe(false)
	expect(catalog.warnings[0]).toContain("damaged")
	expect(imageToolDefinition("generate_image")).toMatchObject({
		function: { parameters: { properties: { model: { enum: ["sketch"] } } } },
	})
})
it("retains a damaged model visibly unavailable instead of treating unreadable choices as empty", () => {
	files.set("brushes.json", "damaged")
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
