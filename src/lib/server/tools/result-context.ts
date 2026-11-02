import type { ToolResult } from "./types"
import { contextCall } from "../chat/context-engine.ts"

/** Bytes are a conservative token bound, including non-ASCII and structured output. */
export const MODEL_RESULT_BYTES = 12_000
export function resultContextBudget(contextWindow = 250_000): number {
	return contextCall("result-context-budget", [contextWindow])
}
export function previewText(text: string, bytes: number): string {
	return contextCall("preview-text", [text, bytes])
}
export function jobResultId(jobId: string): string {
	return `job:${jobId}:result`
}
/** The original typed result survives whenever its model projection fits. */
export function projectToolResult(result: ToolResult, resultId: string, budget = MODEL_RESULT_BYTES): ToolResult {
	const serialized = JSON.stringify(result)
	return contextCall<ToolResult | null>("project-tool-result", [JSON.parse(serialized), resultId, budget]) ?? result
}
export function boundedResultText(text: string, resultId?: string, budget = MODEL_RESULT_BYTES): string {
	return contextCall("bounded-result", [text, resultId, budget])
}
