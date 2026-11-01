import { settingsCall } from "./settings-engine.ts"
export { deviceSettingsPath, SettingsPublishedError } from "./settings.ts"
export function parseDeviceSettings(text: string): Record<string, unknown> {
	return settingsCall("parse-device", { text })
}
export function readDeviceSettingsFile(path: string): Record<string, unknown> {
	return settingsCall("read-device", { devicePath: path })
}
export function readDeviceSettingsRecord(): Record<string, unknown> {
	return settingsCall("read-device")
}
export function writeDeviceSettingsRecord(value: object): void {
	settingsCall("write-device", { value })
}
