import type { DeviceSettings } from "./types.ts"

export const DEFAULT_REASONING_LEVELS = ["low", "medium", "xhigh"] as const

export function parseReasoningLevels(text: string): string[] {
	return [
		...new Set(
			text
				.split(",")
				.map((level) => level.trim())
				.filter(Boolean),
		),
	]
}

export function reasoningOptions(settings: Pick<DeviceSettings, "reasoningLevels" | "defaultReasoningEffort"> = {}) {
	const levels = settings.reasoningLevels ?? [...DEFAULT_REASONING_LEVELS]
	const configured = settings.defaultReasoningEffort?.trim()
	const wanted = configured === "" ? "xhigh" : (configured ?? "xhigh")
	const defaultEffort = levels.includes(wanted) ? wanted : levels[0]
	return { levels, defaultEffort }
}

/** Chat offers a local off switch in addition to the configured model effort labels. */
export function chatReasoningOptions(
	settings: Pick<DeviceSettings, "reasoningLevels" | "defaultReasoningEffort"> = {},
) {
	const { levels, defaultEffort } = reasoningOptions(settings)
	return { levels: levels.length ? ["off", ...levels.filter((level) => level !== "off")] : [], defaultEffort }
}

export function resolveChatReasoningEffort(
	settings: Pick<DeviceSettings, "reasoningLevels" | "defaultReasoningEffort">,
	selected: unknown,
): string | undefined {
	const { levels, defaultEffort } = chatReasoningOptions(settings)
	return typeof selected === "string" && levels.includes(selected) ? selected : defaultEffort
}

export function resolveReasoningEffort(
	settings: Pick<DeviceSettings, "reasoningLevels" | "defaultReasoningEffort">,
	selected: unknown,
): string | undefined {
	const { levels, defaultEffort } = reasoningOptions(settings)
	return typeof selected === "string" && levels.includes(selected) ? selected : defaultEffort
}

/** Configured levels are ordered from lowest to highest; workers default to the first. */
export function resolveWorkerReasoningEffort(
	settings: Pick<DeviceSettings, "reasoningLevels" | "defaultReasoningEffort">,
	selected: unknown,
): string | undefined {
	const { levels } = reasoningOptions(settings)
	return typeof selected === "string" && levels.includes(selected) ? selected : levels[0]
}
