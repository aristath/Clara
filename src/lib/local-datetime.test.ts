import { describe, expect, it } from "vitest"
import {
	LOCAL_DATETIME_FORMAT,
	formatLocalDateTime,
	formatLocalDateTimeWithWeekday,
	formatLocalWeekday,
	parseLocalDateTime,
} from "../../apps/clara-ui/src/browser/index.js"

describe("local datetime format", () => {
	it("formats a local timestamp as YYYY-MM-DD HH:mm:ss", () => {
		const timestamp = new Date(2026, 4, 12, 9, 8, 7).getTime()
		expect(formatLocalDateTime(timestamp)).toBe("2026-05-12 09:08:07")
	})

	it("formats a local timestamp with its weekday for model-visible prompts", () => {
		const monday = new Date(2026, 5, 22, 9, 8, 7).getTime()
		expect(formatLocalWeekday(monday)).toBe("Monday")
		expect(formatLocalDateTimeWithWeekday(monday)).toBe("2026-06-22 09:08:07 (Monday)")
	})

	it("parses the canonical local datetime format", () => {
		const expected = new Date(2026, 4, 12, 9, 8, 7).getTime()
		expect(parseLocalDateTime("2026-05-12 09:08:07", "when")).toBe(expected)
	})

	it("rejects non-canonical and impossible local datetimes", () => {
		expect(() => parseLocalDateTime("2026-05-12T09:08:07.000Z", "when")).toThrow(LOCAL_DATETIME_FORMAT)
		expect(() => parseLocalDateTime("2026-02-31 09:08:07", "when")).toThrow("real local datetime")
	})
})
