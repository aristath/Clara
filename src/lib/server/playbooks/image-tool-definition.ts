import { readImageRecipe } from "../integrations/image-recipes"
import type OpenAI from "openai"
import { readFolderPlaybookFile } from "./folder-files"

export function imageToolDefinition(name: "generate_image" | "edit_image"): OpenAI.Chat.ChatCompletionTool {
	const definitions = JSON.parse(readFolderPlaybookFile("generate-clara-image", "tools.json").content) as Record<
		string,
		OpenAI.Chat.ChatCompletionTool
	>
	const definition = definitions[name]
	if (definition?.type !== "function" || definition.function.name !== name)
		throw new Error(`Image playbook has no ${name} tool definition`)
	const catalog = readImageRecipe()
	const parameters = definition.function.parameters as { properties: Record<string, Record<string, unknown>> }
	const operation = name === "edit_image" ? "edit" : "generate"
	for (const pipeline of Object.values(catalog.pipelines)) {
		if (!pipeline.config.operations.includes(operation)) continue
		Object.assign(parameters.properties, pipeline.config.properties[operation])
		for (const field of pipeline.config.fields) if (field.agent === false) delete parameters.properties[field.key]
	}
	const modelIds = catalog.models
		.filter(
			(m) =>
				m.available !== false &&
				catalog.pipelines[catalog.recipe.models[m.id].pipeline]?.config.operations.includes(operation),
		)
		.map((m) => m.id)
	if (modelIds.length) parameters.properties.model.enum = modelIds
	else delete parameters.properties.model.enum
	for (const model of catalog.models)
		for (const field of model.fields) {
			const property = parameters.properties[field.key]
			if (!property) continue
			if (field.type === "number" || field.type === "integer") {
				if (field.min !== undefined) property.minimum = field.min
				if (field.max !== undefined) property.maximum = field.max
			}
			if (!field.options) continue
			if (field.type === "array") (property.items as Record<string, unknown>).enum = field.options
			else property.enum = field.options
		}
	return definition
}
