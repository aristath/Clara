import { normalizeNumber, normalizeToolArguments } from "../tools/argument-normalization"
import { join } from "node:path"
import { runCommand } from "./shell-exec"
import { shellQuote } from "../tools/shell"
import { getPlaybookByName } from "../playbooks/definitions"
import type {
	MediaGenerationField,
	MediaGenerationModel,
	MediaGenerationChoice,
	MediaGenerationValue,
} from "@clara/shared"
import { readFolderPlaybookFile } from "../playbooks/folder-files"

interface PipelineDefinition {
	describe?: string
	prepare: string
	render: string
	config: string
	files: string[]
	snapshot?: string
}
interface PipelineConfig {
	operations: string[]
	defaults: Record<string, MediaGenerationValue>
	fields: (Omit<MediaGenerationField, "type"> & {
		catalog?: string
	})[]
	references?: MediaGenerationModel["references"]
	properties: Record<string, Record<string, Record<string, unknown>>>
}
interface ImageChoice extends MediaGenerationChoice {
	kind?: string
	triggers?: string[]
	pipeline?: string
	models?: string[]
}
export function readImageRecipe() {
	const files = new Map<string, unknown>()
	const read = (name: string): unknown => {
		if (!files.has(name))
			files.set(name, JSON.parse(readFolderPlaybookFile("generate-clara-image", name).content) as unknown)
		return files.get(name)
	}
	const recipe = read("recipe.json") as {
		default_model: string
		default_subjects: string[]
		models: Record<string, { name: string; pipeline: string; [key: string]: unknown }>
		pipelines: Record<string, PipelineDefinition>
	}
	const warnings: string[] = []
	const choices: Record<string, (ImageChoice & { field: string })[]> = {}
	const pipelines: Record<string, Omit<PipelineDefinition, "config"> & { config: PipelineConfig }> = {}
	for (const [id, definition] of Object.entries(recipe.pipelines)) {
		try {
			const config = read(definition.config) as PipelineConfig
			if (typeof config.operations === "string") config.operations = [config.operations]
			if (!Array.isArray(config.operations)) throw new Error("Pipeline operations are unavailable")
			pipelines[id] = { ...definition, config }
		} catch (error) {
			warnings.push(
				`Image pipeline ${id} needs repair: ${error instanceof Error ? error.message : String(error)}`,
			)
		}
	}
	const models: MediaGenerationModel[] = Object.entries(recipe.models).map(([id, model]) => {
		const pipeline = pipelines[model.pipeline]
		if (!pipeline)
			return {
				id,
				name: model.name,
				kind: "image",
				defaults: {},
				fields: [],
				references: { images: 0, videos: 0, audios: 0, total: 0 },
				available: false,
			}
		let fields: MediaGenerationField[]
		try {
			const modelChoices: (ImageChoice & { field: string })[] = []
			fields = pipeline.config.fields.map((field) => {
				const { catalog: _catalog, ...presentation } = field
				const result: MediaGenerationField = {
					...presentation,
					type: pipeline.config.properties[pipeline.config.operations[0]][field.key]
						.type as MediaGenerationField["type"],
				}
				for (const bound of ["min", "max", "step"] as const) {
					if (result[bound] === undefined) continue
					const value = normalizeNumber(result[bound])
					if (typeof value !== "number" || !Number.isFinite(value))
						throw new Error(`Invalid ${field.key} ${bound}`)
					result[bound] = value
				}
				if (field.catalog) {
					const choices = (read(field.catalog) as ImageChoice[]).filter(
						(choice) =>
							(!choice.pipeline || choice.pipeline === model.pipeline) &&
							(!choice.models || choice.models.includes(id)),
					)
					if (new Set(choices.map((choice) => choice.id)).size !== choices.length)
						throw new Error("Duplicate catalog IDs")
					modelChoices.push(...choices.map((choice) => ({ ...choice, field: field.key })))
					const property = pipeline.config.properties[pipeline.config.operations[0]][field.key]
					const items = property.items as
						| { type?: string; properties?: { strength?: { minimum?: number; maximum?: number } } }
						| undefined
					if (items?.type === "object") {
						result.choices = choices.map(({ id, name, description, tags, strength }) => ({
							id,
							name,
							description,
							tags,
							strength: Number(strength ?? 1),
						}))
						result.min = items.properties?.strength?.minimum
						result.max = items.properties?.strength?.maximum
						result.step = 0.05
					} else {
						result.options = choices.map((choice) => choice.id)
						result.optionLabels = Object.fromEntries(choices.map((choice) => [choice.id, choice.name]))
					}
				}
				return result
			})
			choices[id] = modelChoices
		} catch (error) {
			warnings.push(`Image model ${id} needs repair: ${error instanceof Error ? error.message : String(error)}`)
			return {
				id,
				name: model.name,
				kind: "image",
				defaults: {},
				fields: [],
				references: { images: 0, videos: 0, audios: 0, total: 0 },
				available: false,
			}
		}
		const name = model.name
		const defaults = Object.fromEntries(
			fields.filter((field) => model[field.key] !== undefined).map((field) => [field.key, model[field.key]]),
		)
		return {
			id,
			name,
			kind: "image",
			defaults: normalizeToolArguments(
				{ ...pipeline.config.defaults, ...defaults },
				{ type: "object", properties: pipeline.config.properties[pipeline.config.operations[0]] },
			) as MediaGenerationModel["defaults"],
			fields,
			references: pipeline.config.references ?? { images: 0, videos: 0, audios: 0, total: 0 },
			available: null,
		}
	})
	return { recipe, pipelines, models, choices, warnings }
}

/** Compact selection data shared by generation and editing, without a model lookup round trip. */
export function imageCatalogContext(catalog = readImageRecipe(), compact = false): string {
	const groups = new Map<string, { models: string[]; choices: (ImageChoice & { field: string })[] }>()
	for (const model of catalog.models) {
		if (model.available === false) continue
		const choices = catalog.choices[model.id] ?? []
		const key = JSON.stringify(choices)
		const group = groups.get(key) ?? { models: [], choices }
		group.models.push(model.id)
		groups.set(key, group)
	}
	return [
		"# Available image models, content and styles",
		compact
			? `Default model: ${catalog.recipe.default_model}.`
			: `Default model: ${catalog.recipe.default_model}. Models: ${catalog.models
					.filter((model) => model.available !== false)
					.map(({ id, name }) => `${id}: ${name}`)
					.join("; ")}`,
		...(compact ? ["Compact selection index; labels are shortened. Strengths and triggers are automatic."] : []),
		...Array.from(groups.values(), ({ models, choices }) => {
			const lines = [`Compatible models: ${models.join(", ")}`]
			for (const field of new Set(choices.map((choice) => choice.field)))
				for (const kind of new Set(
					choices.filter((choice) => choice.field === field).map((choice) => choice.kind ?? "content"),
				)) {
					lines.push(`${kind} choices for ${field}:`)
					for (const choice of choices.filter(
						(choice) => choice.field === field && (choice.kind ?? "content") === kind,
					))
						lines.push(
							compact
								? `${choice.id} | ${(choice.description ?? choice.name).split(/\s+/).slice(0, 3).join(" ")}`
								: `${choice.id} | ${choice.description ?? choice.name} [${(choice.tags ?? []).join(", ")}]${choice.triggers?.length ? ` Trigger: ${choice.triggers.join("; ")}` : ""}`,
						)
				}
			return lines.join("\n")
		}),
		...catalog.warnings,
	].join("\n")
}

export async function imageAvailability(catalog: ReturnType<typeof readImageRecipe>) {
	const directory = getPlaybookByName("generate-clara-image")?.playbookDir
	if (!directory) throw new Error("Image playbook is unavailable")
	const ready: Record<string, boolean> = {}
	for (const [id, pipeline] of Object.entries(catalog.pipelines)) {
		if (!pipeline.describe) continue
		const models = Object.fromEntries(
			Object.entries(catalog.recipe.models).filter(([, model]) => model.pipeline === id),
		)
		try {
			const file = join(directory, pipeline.describe)
			const interpreter = file.endsWith(".py") ? "python3" : file.endsWith(".sh") ? "sh" : process.execPath
			const result = await runCommand(`${shellQuote(interpreter)} ${shellQuote(file)}`, {
				timeoutMs: 4000,
				env: { OPERATION: "describe", IMAGE_MODELS: JSON.stringify(models) },
			})
			if (result.exitCode !== 0) throw new Error(result.stderr || "Image pipeline readiness could not be checked")
			Object.assign(ready, JSON.parse(result.stdout))
		} catch (error) {
			catalog.warnings.push(
				`Image pipeline ${id} availability could not be checked: ${error instanceof Error ? error.message : String(error)}`,
			)
		}
	}
	return ready
}
