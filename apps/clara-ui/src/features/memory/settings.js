import { memoryContextFromSettings } from "../../browser/index.js"
export function memorySettingsDraft(settings) {
	return {
		memoryContextEnabled: memoryContextFromSettings(settings).enabled,
		songyaBaseUrl: settings.songyaBaseUrl ?? "http://127.0.0.1:8664",
	}
}
