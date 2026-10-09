import type { ToolResult } from "./types"

/** Bytes are a conservative token bound, including non-ASCII and structured output. */
export const MODEL_RESULT_BYTES = 12_000
export function resultContextBudget(contextWindow = 250_000): number {
	return Math.max(512, Math.min(MODEL_RESULT_BYTES, Math.floor(contextWindow / 32)))
}

export function previewText(text: string, bytes: number): string {
	if (Buffer.byteLength(text) <= bytes) return text
	let end = Math.min(text.length, bytes)
	while (Buffer.byteLength(text.slice(0, end)) > bytes) end = Math.floor(end * 0.8)
	// Avoid splitting a UTF-16 surrogate pair.
	if (end && /[\uD800-\uDBFF]/u.test(text[end - 1])) end--
	return text.slice(0, end)
}

export function jobResultId(jobId: string): string {
	return `job:${jobId}:result`
}

/** Only the model projection is reduced. Executors and workflows retain exact typed results. */
export function projectToolResult(result: ToolResult, resultId: string, budget = MODEL_RESULT_BYTES): ToolResult {
	if (Buffer.byteLength(JSON.stringify(result)) <= budget) return result
	return {
		ok: result.ok,
		text: previewText(result.text, Math.max(0, Math.floor(budget / 4))),
		data: {
			result_id: resultId,
			output_omitted: true,
			instruction:
				"Read the exact saved output with read_tool_result. Do not repeat an action to recover its output.",
		},
	}
}

/** Also protects error paths when durable storage itself is unavailable. */
export function boundedResultText(text: string, resultId?: string, budget = MODEL_RESULT_BYTES): string {
	if (Buffer.byteLength(text) <= budget) return text
	const receipt = resultId
		? `Exact output: ${resultId}. Use read_tool_result to page it.`
		: "Output could not be saved for retrieval. Inspect the existing action and chat history before continuing."
	return `${previewText(text, Math.max(0, budget - 512))}\n[Output omitted from model context.] ${receipt} Do not repeat the action.`
}
