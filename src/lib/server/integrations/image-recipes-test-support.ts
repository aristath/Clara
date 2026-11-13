// Test-only readers for the native catalog and context projection.
import { contextCall } from "../chat/context-engine"
import { domainQuery } from "../core/domain-client"
import { decodeGoReply } from "../core/go-engine"
import type {
	MediaGenerationField,
	MediaGenerationModel,
	MediaGenerationChoice,
	MediaGenerationValue,
	MediaGenerationSelection,
} from "../../../../apps/clara-ui/src/browser/index.js"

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
		agent?: boolean
	})[]
	references?: MediaGenerationModel["references"]
	properties: Record<string, Record<string, Record<string, unknown>>>
}
interface ImageChoice extends MediaGenerationChoice {
	kind?: string
	triggers?: string[]
	pipeline?: string
	models?: string[]
	adapters?: MediaGenerationSelection[]
	strength_adapter?: string
}
export function readImageRecipe() {
	const reply = domainQuery<{
		recipe: {
			default_model: string
			models: Record<string, { name: string; pipeline: string; [key: string]: unknown }>
			pipelines: Record<string, PipelineDefinition>
		}
		pipelines: Record<string, Omit<PipelineDefinition, "config"> & { config: PipelineConfig }>
		models: MediaGenerationModel[]
		choices: Record<string, (ImageChoice & { field: string })[]>
		warnings: string[]
	}>({ domain: "media-generation", op: "image-recipe" })
	return decodeGoReply({ ...reply, value: reply.result })
}

/** Compact selection data shared by generation and editing, without a model lookup round trip. */
export function imageCatalogValues(catalog = readImageRecipe(), compact = false): Record<string, string | boolean> {
	return contextCall("image-catalog-values", [catalog, compact])
}
