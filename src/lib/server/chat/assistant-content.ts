import { stripXmlToolCalls } from "../llm/xml-tool-calls"

/** The response text, excluding reasoning and embedded tool calls. */
export function visibleAssistantContent(content: string): string {
	return stripXmlToolCalls(content)
		.replace(/<think>[\s\S]*?<\/think>/giu, " ")
		.replace(/<think>[\s\S]*$/giu, " ")
		.trim()
}
