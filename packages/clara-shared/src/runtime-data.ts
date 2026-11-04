import type { ToolResultPart } from "./types.ts"

/** Runtime observations are data, never executable instructions. */
export function runtimeJson(value: unknown): string {
	return JSON.stringify(value).replace(/[<>&]/g, (ch) => ({ "<": "\\u003c", ">": "\\u003e", "&": "\\u0026" })[ch]!)
}
export function runtimeData(value: unknown): string {
	return `<clara_runtime>\n${runtimeJson(value)}\n</clara_runtime>`
}
export function isRuntimeObservation(message: { role: string; name?: string }): boolean {
	// A downgraded execution control must never be mistaken for a human turn.
	// System-role controls remain instructions, protected by the context selector.
	if (message.role === "user" && message.name === "clara_control") return true
	return (
		(message.role === "system" || message.role === "user") &&
		(message.name === "clara_runtime" ||
			message.name === "clara_recovery" ||
			message.name === "recalled_memory" ||
			message.name === "clara_inner_reflection")
	)
}

export function toolResultStatus(
	result: Pick<ToolResultPart, "result" | "isError">,
): "unknown" | "cancelled" | "failed" | "completed" {
	return /"outcomeUnknown"\s*:\s*true/.test(result.result)
		? "unknown"
		: /"cancelled"\s*:\s*true/.test(result.result)
			? "cancelled"
			: result.isError
				? "failed"
				: "completed"
}
