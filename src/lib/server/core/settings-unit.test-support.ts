import { join } from "node:path"
import type { DeviceSettings, UserPreferences } from "$lib/types/settings"
import { CLARA_DIR } from "./paths.ts"
import { settingsCall, settingsMutation } from "./settings-engine.ts"
import type { SettingsChange } from "./settings.ts"

export * from "./settings.ts"

// Unit fixtures exercise the same private native owner without retaining
// editor/operator-only helpers in the application bundle.
export function deviceSettingsPath(root = CLARA_DIR) {
	return join(root, "shared/settings.json")
}
export function saveDeviceSettings(value: DeviceSettings): void {
	settingsCall("save-device", { value })
}
export function saveDeviceSettingsFromEditor(value: unknown): Promise<SettingsChange<DeviceSettings>> {
	return settingsMutation("save-editor", { value })
}
export function readDeviceSettingsRecord(): Record<string, unknown> {
	return settingsCall("read-device")
}
export function writeDeviceSettingsRecord(value: object): void {
	settingsCall("write-device", { value })
}
export function validateDeviceSettings(value: unknown): DeviceSettings {
	return settingsCall("validate-device", { value })
}
export function validateUserPreferences(value: unknown): UserPreferences {
	return settingsCall("validate-user", { value })
}
