import { audioConfig } from "../audio/config.ts"
import type { DeviceSettings, UserPreferences } from "$lib/types/settings"
import { settingsCall } from "./settings-engine.ts"
export function validateDeviceSettings(value: unknown): DeviceSettings {
	return settingsCall("validate-device", { value, microphones: audioConfig().streamingBaseURLs.length })
}
export function validateUserPreferences(value: unknown): UserPreferences {
	return settingsCall("validate-user", { value })
}
