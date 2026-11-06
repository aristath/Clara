import { describe, expect, it } from "vitest"
import { normalizePOST as POST } from "../../../../test-agenda-api"
import type { EventItem } from "$lib/server/events/model"

async function normalize(input: Record<string, unknown>) {
	return POST({
		request: new Request("http://test/api/calendar/normalize", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(input),
		}),
	} as Parameters<typeof POST>[0])
}

describe("calendar normalization", () => {
	it("canonicalizes the complete event, including nested schedules, without writing it", async () => {
		const at = { year: 2026, month: 11, day: 5, hour: 10, timeZone: "Europe/Athens" }
		const response = await normalize({
			title: " Event ",
			at,
			duration: "PT01H",
			recurrence: { frequency: "yearly", byMonth: ["02"], until: "2027-12-31T10:00" },
			inclusionRules: [{ frequency: "monthly", until: "2027-12-31T10:00" }],
			exclusionRules: [{ frequency: "yearly", byMonth: ["03"] }],
			metadata: { calendarSync: { calendar: "main", uid: "keep-me" } },
			exceptions: [{ originalStart: 1, replacement: { title: " Moved ", at, duration: "PT01H" } }],
		})
		expect(response.status).toBe(200)
		const event = (await response.json()) as Omit<EventItem, "id">
		expect(event).toMatchObject({
			title: "Event",
			duration: "PT1H",
			recurrence: { byMonth: ["2"], until: "2027-12-31T10:00:00" },
			inclusionRules: [{ until: "2027-12-31T10:00:00" }],
			exclusionRules: [{ byMonth: ["3"] }],
			metadata: { calendarSync: { calendar: "main", uid: "keep-me" } },
			exceptions: [{ replacement: { title: "Moved", duration: "PT1H" } }],
		})
		expect(event).not.toHaveProperty("id")
		expect(await (await normalize(event)).json()).toEqual(event)
	})

	it("retains removals and cancellations while omitting empty schedule arrays", async () => {
		const event = (await (
			await normalize({
				title: "Cancelled",
				at: { year: 2026, month: 11, day: 5 },
				recurrence: null,
				inclusionRules: [],
				additionalDates: [],
				excludedDates: [],
				exclusionRules: [],
				exceptions: [{ originalStart: 1, replacement: null }],
			})
		).json()) as Omit<EventItem, "id">
		expect(event.recurrence).toBeNull()
		expect(event.exceptions).toEqual([{ originalStart: 1 }])
		expect(event).not.toHaveProperty("inclusionRules")
	})

	it("supports unknown-year birthday anchors", async () => {
		const event = (await (
			await normalize({
				title: "Birthday",
				allDay: true,
				at: { month: 2, day: 29 },
				recurrence: { frequency: "yearly" },
			})
		).json()) as Omit<EventItem, "id">
		expect(event.at).toMatchObject({ month: 2, day: 29 })
		expect(event.at).not.toHaveProperty("year")
	})

	it("returns invalid input as an actionable request error", async () => {
		await expect(normalize({ title: "", at: {} })).rejects.toMatchObject({ status: 400 })
	})
})
