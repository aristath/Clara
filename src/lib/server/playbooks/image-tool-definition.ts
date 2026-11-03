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
	return definition
}
