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
import { stringArgOr } from "../tools/types"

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

/** Metadata only: no shell, model loading, or generation. Read fresh editable definitions each time. */
export function imageCatalog(args: Record<string, unknown>, maxBytes = 8000): string {
	const catalog = readImageRecipe()
	const model = stringArgOr(args.model, "model", catalog.recipe.default_model)
	if (!catalog.recipe.models[model]) throw new Error(`Unknown image model: ${model}`)
	const available = catalog.choices[model]
	if (!available) throw new Error(catalog.warnings.join("\n") || `Image model ${model} needs repair`)
	const normalize = (value: string) =>
		value
			.trim()
			.toLowerCase()
			.replace(/[-_\s]+/g, " ")
	const kind = normalize(stringArgOr(args.kind, "kind", ""))
	const tags = (Array.isArray(args.tags) ? args.tags : [args.tags])
		.flatMap((tag: unknown) => stringArgOr(tag, "tags", "").split(","))
		.map(normalize)
		.filter(Boolean)
	const matches = available.filter((item) => {
		const itemTags = (item.tags ?? []).map(normalize)
		return (!kind || normalize(item.kind ?? "content") === kind) && tags.every((tag) => itemTags.includes(tag))
	})
	const tagList = (items: typeof available) =>
		Object.fromEntries(
			[...new Set(items.map((item) => item.kind ?? "content"))]
				.sort()
				.map((kind) => [
					kind,
					[
						...new Set(
							items
								.filter((item) => (item.kind ?? "content") === kind)
								.flatMap((item) => item.tags ?? []),
						),
					].sort(),
				]),
		)
	const warnings = catalog.warnings.length ? { warnings: catalog.warnings } : {}
	if (!tags.length || !matches.length)
		return JSON.stringify({
			model,
			models: catalog.models.filter((item) => item.available !== false).map(({ id, name }) => ({ id, name })),
			tags: tagList(available.filter((item) => !kind || normalize(item.kind ?? "content") === kind)),
			next: `${tags.length ? "No matches. " : ""}Choose tags from this list, then call image_catalog with those tags for matching items.`,
			...warnings,
		})
	const entries = matches.map(({ id, name, field, kind, description, tags, triggers, strength }) => ({
		id,
		name,
		field,
		kind: kind ?? "content",
		description,
		tags,
		triggers,
		strength,
	}))
	const result = JSON.stringify({
		model,
		total: entries.length,
		entries,
		next: "Pass selected IDs to generate_image or edit_image in the named field. Omitted strengths use defaults; triggers are automatic.",
		...warnings,
	})
	if (Buffer.byteLength(result) <= maxBytes || entries.length <= 1) return result
	return JSON.stringify({
		model,
		total: entries.length,
		tags: tagList(matches),
		next: "Many matches. Add another tag from this list to see concise choices.",
		...warnings,
	})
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
