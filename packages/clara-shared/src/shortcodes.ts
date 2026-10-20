import { runtimeData, runtimeJson } from "./runtime-data.ts"
import type { MessagePart, ToolCallPart, ToolResultPart } from "./types.ts"

export type ShortcodeStatus = "pending" | "completed" | "failed" | "unknown" | "cancelled"
export interface ShortcodeReceipt {
	name: string
	callId: string
	status: ShortcodeStatus
	jobId?: string
}

/** Existing transcripts keep their canonical backend records; recover their shortcode origin at read time. */
export function shortcodeOrigin(result: ToolResultPart, parts: readonly MessagePart[]): ToolCallPart | undefined {
	const direct = parts.find(
		(part): part is ToolCallPart =>
			part.type === "tool_call" && !!part.shortcode && part.id === (result.shortcode?.callId ?? result.id),
	)
	if (direct) return direct
	if (!result.id.startsWith("job-result:")) return undefined
	const jobId = result.id.slice("job-result:".length)
	const accepted = parts.find(
		(part): part is ToolResultPart => part.type === "tool_result" && acceptedShortcodeJob(part.result) === jobId,
	)
	return accepted ? shortcodeOrigin(accepted, parts) : undefined
}

export function acceptedShortcodeJob(text: string): string | undefined {
	if (!text.startsWith("Tool job accepted.")) return undefined
	return /"job_id"\s*:\s*"([^"]+)"/.exec(text)?.[1]
}

export function shortcodeReceipt(result: ToolResultPart, parts: readonly MessagePart[]): ShortcodeReceipt | undefined {
	if (result.shortcode) return result.shortcode
	const call = shortcodeOrigin(result, parts)
	if (!call?.shortcode) return undefined
	const jobId =
		acceptedShortcodeJob(result.result) ?? (result.id.startsWith("job-result:") ? result.id.slice(11) : undefined)
	const status = toolResultStatus(result)
	return { name: call.shortcode.name, callId: call.id, status, ...(jobId ? { jobId } : {}) }
}

export function toolResultStatus(result: Pick<ToolResultPart, "result" | "isError">): ShortcodeStatus {
	return acceptedShortcodeJob(result.result)
		? "pending"
		: /^Background job \S+ unknown\./.test(result.result) || /"outcomeUnknown"\s*:\s*true/.test(result.result)
			? "unknown"
			: /^Background job \S+ cancelled\./.test(result.result)
				? "cancelled"
				: result.isError
					? "failed"
					: "completed"
}

export function shortcodeLabel(receipt: ShortcodeReceipt, failure?: string): string {
	const label = `<${receipt.name}> ${receipt.status === "completed" ? "✓" : receipt.status}`
	const reason =
		receipt.status === "failed"
			? failure
					?.replace(/^Background job \S+ \S+\.\r?\n/, "")
					.split("\n", 1)[0]
					.replace(/^Error:\s*/, "")
					.trim()
			: undefined
	return reason ? `${label}: ${reason}` : label
}

/** Runtime observation, never an assistant-authored native function call. */
export function shortcodeReceiptText(
	result: ToolResultPart,
	parts: readonly MessagePart[],
	details = result.result,
): string {
	const receipt = shortcodeReceipt(result, parts)
	if (!receipt) return details
	const notes = shortcodeOrigin(result, parts)?.shortcode?.notes ?? []
	return runtimeData({
		kind: "inline_action_result",
		name: receipt.name,
		call_id: receipt.callId,
		status: receipt.status,
		...(receipt.jobId ? { job_id: receipt.jobId } : {}),
		...(notes.length ? { recovery: notes } : {}),
		result: details,
	})
}

/** Historical intent lives in runtime data, never reconstructed assistant speech. */
export function inlineActionData(call: ToolCallPart, parts: readonly MessagePart[]): string {
	const raw = call.shortcode!.raw
	// Find the opening delimiter without mistaking a quoted property value for it.
	let quote = "",
		end = -1
	for (let i = 1; i < raw.length; i++) {
		const ch = raw[i]
		if (quote) {
			if (ch === quote) quote = ""
		} else if (ch === '"' || ch === "'") quote = ch
		else if (ch === ">") {
			end = i
			break
		}
	}
	const body = end < 0 ? "" : raw.slice(end + 1).replace(new RegExp(`</${call.shortcode!.name}\\s*>?$`, "i"), "")
	const spoken = parts
		.filter((p) => p.type === "text")
		.map((p) => p.text)
		.join("")
	const visible = call.shortcode!.visible ?? (!!body && spoken.includes(body))
	return runtimeJson({
		kind: "inline_action",
		name: call.shortcode!.name,
		call_id: call.id,
		...(visible ? { content: "In the adjacent assistant text." } : { expression: raw }),
		revision: call.shortcode!.revision,
		...(call.shortcode!.notes.length ? { recovery: call.shortcode!.notes } : {}),
	})
}
