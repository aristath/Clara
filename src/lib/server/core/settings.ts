import { join } from "node:path"
import { CLARA_DIR } from "./paths.ts"
import { settingsCall, settingsMutation, settingsRead } from "./settings-engine.ts"
import { audioConfig } from "../audio/config.ts"
import type { DeviceSettings, Settings, UserPreferences } from "$lib/types/settings"
export { SettingsPublishedError } from "./settings-engine.ts"
export interface SettingsChange<T> {
	previous: T
	saved: T
}
export function deviceSettingsPath(root = CLARA_DIR): string {
	return join(root, "shared", "settings.json")
}
export async function loadSettings(): Promise<Settings> {
	return settingsRead("load")
}
export function loadDeviceSettings(): DeviceSettings {
	return settingsCall("load-device")
}
export async function loadUserPreferences(): Promise<UserPreferences> {
	return settingsRead("load-user")
}
export function saveDeviceSettings(settings: DeviceSettings): void {
	settingsCall("save-device", { value: settings })
}
export async function saveUserPreferences(preferences: UserPreferences): Promise<void> {
	await settingsMutation("save-user", { value: preferences })
}
export async function saveDeviceSettingsFromEditor(value: unknown): Promise<SettingsChange<DeviceSettings>> {
	return settingsMutation("save-editor", { value, microphones: audioConfig().streamingBaseURLs.length })
}

export async function setSubconsciousEnabled(enabled: boolean): Promise<SettingsChange<DeviceSettings>> {
	return settingsMutation("set-subconscious", { value: enabled })
}
