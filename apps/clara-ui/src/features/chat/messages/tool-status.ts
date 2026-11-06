import { toolResultStatus, type ToolCallPart, type ToolResultPart } from "@clara/shared"

export function toolCallStatus(
	call: ToolCallPart,
	results: ReadonlyMap<string, ToolResultPart>,
	streaming: boolean,
): string | undefined {
	const result = results.get(call.id)
	if (!result) return streaming ? "running" : "pending"
	return toolResultStatus(result)
}
