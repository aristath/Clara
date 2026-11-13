import type { DeviceSettings } from "./types.js"
export declare function parseReasoningLevels(text: string): string[]
export declare function reasoningOptions(
	settings?: Pick<DeviceSettings, "reasoningLevels" | "defaultReasoningEffort">,
): {
	levels: string[]
	defaultEffort: string
}
/** Chat offers a local off switch in addition to the configured model effort labels. */
export declare function chatReasoningOptions(
	settings?: Pick<DeviceSettings, "reasoningLevels" | "defaultReasoningEffort">,
): {
	levels: string[]
	defaultEffort: string
}
export declare function resolveChatReasoningEffort(
	settings: Pick<DeviceSettings, "reasoningLevels" | "defaultReasoningEffort">,
	selected: unknown,
): string | undefined
export declare function resolveReasoningEffort(
	settings: Pick<DeviceSettings, "reasoningLevels" | "defaultReasoningEffort">,
	selected: unknown,
): string | undefined
