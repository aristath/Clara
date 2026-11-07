import { toolRegistry } from "./native-registry.ts"

export const TOOL_RESULT_LIMIT_CHARS = 64 * 1024

export function limitToolResultText(result: string, limit = TOOL_RESULT_LIMIT_CHARS): string {
	return toolRegistry("limit-result", { result, limit })
}
