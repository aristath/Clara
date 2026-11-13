import { describe, expect, it } from "vitest"
import type { EventDateParts } from "../../../../../../apps/clara-ui/src/browser/index.js"
import { previewPOST as POST } from "../../../../test-agenda-api"

interface Preview {
	startEpochMs: number
	endEpochMs: number
	endAt: EventDateParts
	duration: string
	displayEndAt: EventDateParts
}
function preview(input: Record<string, unknown>) {
	return POST({
		request: new Request("http://test/api/calendar/preview", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(input),
		}),
	} as Parameters<typeof POST>[0])
}
describe("calendar preview", () => {
	it("distinguishes calendar days from elapsed hours across DST", async () => {
		const at = { year: 2026, month: 3, day: 28, hour: 12, timeZone: "Europe/Athens" }
		const day = (await (await preview({ at, duration: "P1D" })).json()) as Preview
		const hours = (await (await preview({ at, duration: "PT24H" })).json()) as Preview
		expect(day.endEpochMs - day.startEpochMs).toBe(23 * 3600000)
		expect(hours.endEpochMs - hours.startEpochMs).toBe(24 * 3600000)
		expect(day.endAt.hour).toBe(12)
		expect(hours.endAt.hour).toBe(13)
	})
	it("round trips inclusive all-day editor dates with exclusive calculation bounds", async () => {
		const at = { year: 2026, month: 3, day: 28, timeZone: "Europe/Athens" }
		const endAt = { ...at, day: 30 }
		const result = (await (await preview({ at, endAt, allDay: true })).json()) as Preview
		expect(result).toMatchObject({ duration: "P3D", endAt: { day: 31 }, displayEndAt: { day: 30 } })
		const reopened = (await (await preview({ at, duration: result.duration, allDay: true })).json()) as Preview
		expect(reopened).toEqual(result)
	})
	it("shifts clock-change gaps forward and rejects reversed dates", async () => {
		const shifted = await preview({ at: "29/03/2026 03:30" })
		expect(await shifted.json()).toMatchObject({ at: { hour: 4, minute: 30, timeZone: "Europe/Athens" } })
		await expect(
			preview({ at: { year: 2026, month: 1, day: 1 }, endAt: { year: 2025, month: 1, day: 1 } }),
		).rejects.toThrow()
	})
})
