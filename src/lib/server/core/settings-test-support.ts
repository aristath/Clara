import type { DeviceSettings } from "$lib/types/settings"
import { settingsMutation } from "./settings-engine.ts"

export * from "./settings.ts"

// Browser fixtures share Node's callback loop with the execution host. Keep
// setup asynchronous while Go restores observations and publishes the save.
export async function saveDeviceSettings(value: DeviceSettings): Promise<void> {
	await settingsMutation("save-device", { value })
}
