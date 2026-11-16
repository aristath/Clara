import type { ToolResultPart } from "./types.js"
export declare function isRuntimeObservation(message: { role: string; name?: string }): boolean
export declare function toolResultStatus(
	result: Pick<ToolResultPart, "result" | "isError">,
): "unknown" | "cancelled" | "failed" | "completed"
