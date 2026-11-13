import defaults from "../../../../packages/settings/defaults.json" with { type: "json" }
import fields from "../../../../packages/settings/fields.json" with { type: "json" }
export function memoryContextFromSettings(settings) {
	return { enabled: settings.memoryContext?.enabled !== false }
}
export function memoryContextFromForm(form) {
	return memoryContextFromSettings({ memoryContext: form })
}
export function deviceSettingsFromSettings(settings, overrides = {}) {
	return {
		...Object.fromEntries(
			Object.keys({ ...defaults, ...fields })
				.filter((key) => settings[key] !== undefined)
				.map((key) => [key, settings[key]]),
		),
		...overrides,
	}
}
