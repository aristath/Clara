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

/** Preserve the outcome and useful references, not an independently shortened description of the act. */
export function actionSummary(result: ToolResultPart, parts: MessagePart[]): string {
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
	return runtimeJson({
		kind: receipt ? "inline_action_result" : "tool_result",
		name: receipt?.name ?? result.name,
		call_id: receipt?.callId ?? result.id,
		status,
		...(action?.expression ? { expression: action.expression } : {}),
		...(action?.content_ref ? { content_ref: action.content_ref } : {}),
		...(jobId ? { job_id: jobId } : {}),
		...(Object.keys(refs).length ? { refs } : {}),
		...(status === "failed" || status === "unknown" ? { detail: result.result.split("\n")[0].slice(0, 400) } : {}),
	})
}
