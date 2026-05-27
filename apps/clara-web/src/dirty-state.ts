const SETTINGS_DISCARD_MESSAGE = "Discard unsaved settings changes?"

let settingsDirty = false

export function setSettingsDirty(dirty: boolean) {
	settingsDirty = dirty
}

export function hasSettingsDirty(): boolean {
	return settingsDirty
}

export function confirmDiscardSettingsChanges(confirmFn: (message: string) => boolean = window.confirm): boolean {
	return !settingsDirty || confirmFn(SETTINGS_DISCARD_MESSAGE)
}

export function settingsDiscardMessage(): string {
	return SETTINGS_DISCARD_MESSAGE
}
