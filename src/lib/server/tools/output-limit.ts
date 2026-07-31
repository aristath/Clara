import { llmString } from "../llm/strings"

export const TOOL_RESULT_LIMIT_CHARS = 64 * 1024

export function limitToolResultText(result: string, limit = TOOL_RESULT_LIMIT_CHARS): string {
	if (result.length <= limit) return result
	return llmString("tool_results.omitted_too_large", {
		size: result.length,
		limit,
	})
}
