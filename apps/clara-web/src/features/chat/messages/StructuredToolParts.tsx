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

export function StructuredToolParts({ parts }: { parts: MessagePart[] }) {
	const tools = parts.filter(isStructuredToolPart)
	if (tools.length === 0) return null

	return (
		<div className="markdown-content structured-tool-parts">
			{tools.map((part, index) => {
				const call = part.type === "tool_call"
				return (
					<details
						key={`${part.type}:${part.id}:${index}`}
						className={`tool-details structured-tool-details${part.type === "tool_result" && part.isError ? " error" : ""}`}
					>
						<summary>{`${call ? "Tool call" : "Tool result"}: ${part.name}`}</summary>
						<pre className="structured-tool-code">
							<code>{formatToolValue(call ? part.args : part.result)}</code>
						</pre>
					</details>
				)
			})}
		</div>
	)
}
