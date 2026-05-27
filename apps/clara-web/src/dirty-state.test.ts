import { describe, expect, it, vi } from "vitest"
import {
	confirmDiscardSettingsChanges,
	hasSettingsDirty,
	setSettingsDirty,
	settingsDiscardMessage,
} from "./dirty-state"

describe("settings dirty state", () => {
	it("does not prompt when settings are clean", () => {
		const confirm = vi.fn(() => false)
		setSettingsDirty(false)

		expect(confirmDiscardSettingsChanges(confirm)).toBe(true)
		expect(confirm).not.toHaveBeenCalled()
	})

	it("prompts when settings are dirty", () => {
		const confirm = vi.fn(() => false)
		setSettingsDirty(true)

		expect(hasSettingsDirty()).toBe(true)
		expect(confirmDiscardSettingsChanges(confirm)).toBe(false)
		expect(confirm).toHaveBeenCalledWith(settingsDiscardMessage())

		setSettingsDirty(false)
	})
})
