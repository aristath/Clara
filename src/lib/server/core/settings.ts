import { settingsCall, settingsMutation } from "./settings-engine.ts"
import type { DeviceSettings, Settings, UserPreferences } from "$lib/types/settings"
export { SettingsPublishedError } from "./settings-engine.ts"
export interface SettingsChange<T> {
	previous: T
	saved: T
}
export async function loadSettings(): Promise<Settings> {
	return settingsMutation("load")
}
export function loadDeviceSettings(): DeviceSettings {
	return settingsCall("load-device")
}
export async function loadUserPreferences(): Promise<UserPreferences> {
	return settingsMutation("load-user")
}
export async function saveUserPreferences(preferences: UserPreferences): Promise<void> {
	await settingsMutation("save-user", { value: preferences })
}
export async function setSubconsciousEnabled(enabled: boolean): Promise<SettingsChange<DeviceSettings>> {
	return settingsMutation("set-subconscious", { value: enabled })
}
