export function isRuntimeObservation(message) {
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
export function toolResultStatus(result) {
	return /"outcomeUnknown"\s*:\s*true/.test(result.result)
		? "unknown"
		: /"cancelled"\s*:\s*true/.test(result.result)
			? "cancelled"
			: result.isError
				? "failed"
				: "completed"
}
