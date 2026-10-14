import type { ToolResult } from "../tools/types"

/** Explicit envelope distinguishes final structured results from ordinary JSON outputs. */
export function encodePlaybookResult(result: ToolResult): string {
	return JSON.stringify({ type: "playbook-result", result })
}

export function decodePlaybookResult(output: string): ToolResult | null {
	try {
		const value = JSON.parse(output) as { type?: unknown; result?: ToolResult }
		if (
			value?.type !== "playbook-result" ||
			typeof value.result?.ok !== "boolean" ||
			typeof value.result.text !== "string"
		)
			return null
		return value.result
	} catch {
		return null
	}
}
