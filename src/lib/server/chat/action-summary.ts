import {
	runtimeJson,
	inlineActionData,
	shortcodeReceipt,
	shortcodeOrigin,
	toolResultStatus,
	acceptedShortcodeJob,
	type MessagePart,
	type ToolResultPart,
} from "@clara/shared"
import { MODEL_RESULT_BYTES, previewText } from "../tools/result-context.ts"
import { chatToolResultId, resultRetrievalInstruction } from "./tool-result-reference.ts"

/** Preserve the outcome and useful references, not an independently shortened description of the act. */
export function actionSummary(
	result: ToolResultPart,
	parts: MessagePart[],
	options: { messageId?: number; retainResult?: boolean } = {},
): string {
	const receipt = shortcodeReceipt(result, parts)
	const call =
		shortcodeOrigin(result, parts) ?? parts.find((part) => part.type === "tool_call" && part.id === result.id)
	let data: Record<string, unknown> = {}
	const offset = result.result.lastIndexOf("\n[data]\n")
	if (offset >= 0) {
		try {
			const parsed: unknown = JSON.parse(result.result.slice(offset + 8))
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) data = parsed as Record<string, unknown>
		} catch {
			/* Original output remains retrievable. */
		}
	}
	const refs: Record<string, unknown> = {}
	for (const key of ["id", "path", "asset_id", "result_id", "session_id", "message_id"])
		if (typeof data[key] === "string" || typeof data[key] === "number") refs[key] = data[key]
	const jobId = receipt?.jobId ?? acceptedShortcodeJob(result.result)
	const status = receipt?.status ?? toolResultStatus(result)
	const action =
		call?.type === "tool_call" && call.shortcode
			? (JSON.parse(inlineActionData(call, parts)) as { expression?: string; content_ref?: string })
			: undefined
	const facts = {
		kind: receipt ? "inline_action_result" : "tool_result",
		name: receipt?.name ?? result.name,
		call_id: receipt?.callId ?? result.id,
		status,
		...(action?.expression ? { expression: action.expression } : {}),
		...(action?.content_ref ? { content_ref: action.content_ref } : {}),
		...(jobId ? { job_id: jobId } : {}),
		...(Object.keys(refs).length ? { refs } : {}),
		...(status === "failed" || status === "unknown" ? { detail: result.result.split("\n")[0].slice(0, 400) } : {}),
	}
	const resultId = chatToolResultId(options.messageId, result.id)
	const reference = resultId ? { result_id: resultId } : {}
	if (options.retainResult && Buffer.byteLength(result.result) <= MODEL_RESULT_BYTES) {
		const complete = runtimeJson({ ...facts, ...reference, result: result.result })
		if (Buffer.byteLength(complete) <= MODEL_RESULT_BYTES) return complete
	}
	const omitted = {
		...facts,
		compacted: true,
		...reference,
		...(resultId ? { instruction: resultRetrievalInstruction(resultId) } : {}),
	}
	if (!options.retainResult) return runtimeJson(omitted)
	// Bound the serialized observation, including JSON escaping and the usable reference.
	const characters = [...previewText(result.result, MODEL_RESULT_BYTES)]
	let low = 0,
		high = characters.length
	while (low < high) {
		const middle = Math.ceil((low + high) / 2)
		if (
			Buffer.byteLength(runtimeJson({ ...omitted, result: characters.slice(0, middle).join("") })) <=
			MODEL_RESULT_BYTES
		)
			low = middle
		else high = middle - 1
	}
	return runtimeJson({ ...omitted, result: characters.slice(0, low).join("") })
}
