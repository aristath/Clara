import type { DeviceSettings, Settings } from "./types.js"
export interface MemoryContextSettings {
	enabled: boolean
}
export type MemoryContextForm = MemoryContextSettings
export declare function memoryContextFromSettings(settings: Pick<Settings, "memoryContext">): MemoryContextSettings
export declare function memoryContextFromForm(form: MemoryContextForm): MemoryContextSettings
export declare function deviceSettingsFromSettings(
	settings: Settings,
	overrides?: {
		defaultModel?: string
	},
): DeviceSettings
