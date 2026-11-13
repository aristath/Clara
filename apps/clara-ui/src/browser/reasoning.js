// Loaded settings already contain the Go owner's canonical choices.
export function parseReasoningLevels(text) {
	return [
		...new Set(
			text
				.split(",")
				.map((level) => level.trim())
				.filter(Boolean),
		),
	]
}
export function reasoningOptions(settings = {}) {
	const levels = settings.reasoningLevels ?? []
	return {
		levels,
		defaultEffort: levels.includes(settings.defaultReasoningEffort) ? settings.defaultReasoningEffort : levels[0],
	}
}
export function chatReasoningOptions(settings = {}) {
	const { levels, defaultEffort } = reasoningOptions(settings)
	return { levels: levels.length ? ["off", ...levels.filter((level) => level !== "off")] : [], defaultEffort }
}
export function resolveReasoningEffort(settings, selected) {
	const { levels, defaultEffort } = reasoningOptions(settings)
	return typeof selected === "string" && levels.includes(selected) ? selected : defaultEffort
}
export function resolveChatReasoningEffort(settings, selected) {
	const { levels, defaultEffort } = chatReasoningOptions(settings)
	return typeof selected === "string" && levels.includes(selected) ? selected : defaultEffort
}
