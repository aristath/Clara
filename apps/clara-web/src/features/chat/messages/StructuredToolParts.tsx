import { ToolReceipt } from "./ToolReceipt"
import type { MessagePart, ToolCallPart, ToolResultPart } from "@clara/shared"

type StructuredToolPart = ToolCallPart | ToolResultPart

function isStructuredToolPart(part: MessagePart): part is StructuredToolPart {
	return part.type === "tool_call" || part.type === "tool_result"
}

function formatToolValue(value: unknown): string {
	if (typeof value === "string") {
		const trimmed = value.trim()
		if (!trimmed) return ""
		try {
			return JSON.stringify(JSON.parse(trimmed), null, 4)
		} catch {
			return trimmed
		}
	}
	try {
		return JSON.stringify(value, null, 4) ?? String(value)
	} catch {
		return String(value)
	}
}

export function toolCallStatus(
	call: ToolCallPart,
	results: ReadonlyMap<string, ToolResultPart>,
	streaming: boolean,
): string | undefined {
	const result = results.get(call.id)
	if (!result) return call.id.startsWith("legacy-display-") ? undefined : streaming ? "running" : "pending"
	if (result.result.startsWith("Tool job accepted.")) {
		const jobId = /"job_id"\s*:\s*"([^"]+)"/.exec(result.result)?.[1]
		const completed = jobId ? results.get(`job-result:${jobId}`) : undefined
		if (!completed) return "background pending"
		if (completed.result.startsWith(`Background job ${jobId} cancelled.`)) return "cancelled"
		return completed.isError ? "failed" : "completed"
	}
	return result.isError ? "failed" : "completed"
}

export function StructuredToolParts({
	parts,
	status,
	label,
}: {
	parts: MessagePart[]
	status?: string
	label?: string
}) {
	const tools = parts.filter(isStructuredToolPart)
	if (tools.length === 0) return null

	return (
		<>
			{tools.map((part, index) => {
				const call = part.type === "tool_call"
				return (
					<ToolReceipt
						key={`${part.type}:${part.id}:${index}`}
						className="structured-tool-details"
						failed={part.type === "tool_result" && part.isError}
						label={
							<>
								{label ?? `${call ? "Tool call" : "Tool result"}: ${part.name}`}
								{call && status ? <span aria-label="Tool status">{` · ${status}`}</span> : null}
							</>
						}
					>
						{formatToolValue(call ? part.args : part.result)}
					</ToolReceipt>
				)
			})}
		</>
	)
}
