import { describe, expect, it } from "vitest"
import { DEFAULT_AUTONOMY_SETTINGS } from "@clara/shared"
import { autonomyMillisecondsFromMinutes, autonomyMinutesFromMilliseconds } from "./SettingsView"

describe("SettingsView autonomy units", () => {
	it("defaults both autonomy controls to 120 minutes", () => {
		expect(autonomyMinutesFromMilliseconds(DEFAULT_AUTONOMY_SETTINGS.generic.intervalMs)).toBe(120)
		expect(autonomyMinutesFromMilliseconds(DEFAULT_AUTONOMY_SETTINGS.user.intervalMs)).toBe(120)
	})
	it("shows persisted millisecond values as minutes", () => {
		expect(autonomyMinutesFromMilliseconds(30 * 60 * 1000)).toBe(30)
		expect(autonomyMinutesFromMilliseconds(90 * 1000)).toBe(1.5)
	})

	it("converts edited minute values back to milliseconds", () => {
		expect(autonomyMillisecondsFromMinutes(45, 1000)).toBe(45 * 60 * 1000)
		expect(autonomyMillisecondsFromMinutes("1.5", 1000)).toBe(90 * 1000)
	})

	it("preserves the current value while the input is empty or invalid", () => {
		expect(autonomyMillisecondsFromMinutes("", 30 * 60 * 1000)).toBe(30 * 60 * 1000)
		expect(autonomyMillisecondsFromMinutes("not-a-number", 5 * 60 * 1000)).toBe(5 * 60 * 1000)
	})
})
