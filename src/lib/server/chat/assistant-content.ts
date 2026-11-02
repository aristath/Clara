import { responseCall } from "../llm/response-engine.ts"
/** The response text, excluding reasoning and embedded tool calls. */
export function visibleAssistantContent(content: string): string {
	return responseCall("visible", [content])
}
