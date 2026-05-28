import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { __setEventHandleForTests, createEventDb, type EventHandle } from "../events/store"
import { eventTools } from "./events"

let event: EventHandle

function tool(name: string) {
	const found = eventTools.find((entry) => entry.name === name)
	if (!found) throw new Error(`${name} tool missing`)
	return found
}

describe("event tools", () => {
	beforeEach(() => {
		event = createEventDb(":memory:")
		__setEventHandleForTests(event)
	})

	afterEach(() => {
		__setEventHandleForTests(null)
		event.db.close()
	})

	it("adds and queries event items by date blobs", async () => {
		const created = await tool("event_item_add").execute({
			title: "Take medication",
			at: { year: 2026, month: 5, day: 28, hour: 9, minute: 0 },
			recurrence: { "@type": "RecurrenceRule", frequency: "daily", interval: 2 },
			metadata: { medication: "demo" },
		})

		expect(created).toMatchObject({
			ok: true,
			data: {
				item: expect.objectContaining({
					id: 1,
					title: "Take medication",
					at: { year: 2026, month: 5, day: 28, hour: 9, minute: 0 },
					recurrence: { "@type": "RecurrenceRule", frequency: "daily", interval: 2 },
				}),
			},
		})

		const listed = await tool("event_query").execute({
			from: { year: 2026, month: 5, day: 28 },
			to: { year: 2026, month: 6, day: 1 },
		})

		expect(listed).toMatchObject({
			ok: true,
			data: {
				occurrences: [
					expect.objectContaining({ item_id: 1, title: "Take medication", recurring: true, at: { year: 2026, month: 5, day: 28, hour: 9, minute: 0 } }),
					expect.objectContaining({ item_id: 1, title: "Take medication", recurring: true, at: { year: 2026, month: 5, day: 30, hour: 9, minute: 0 } }),
					expect.objectContaining({ item_id: 1, title: "Take medication", recurring: true, at: { year: 2026, month: 6, day: 1, hour: 9, minute: 0 } }),
				],
			},
		})
	})

	it("queries event items by text without requiring a date range", async () => {
		await tool("event_item_add").execute({
			title: "John's birthday",
			description: "Turns 40 this year",
			all_day: true,
			at: { month: 5, day: 24 },
			recurrence: { "@type": "RecurrenceRule", frequency: "yearly" },
			metadata: { person: "John", birth_year: 1986 },
		})

		const result = await tool("event_query").execute({ query: "John birthday" })

		expect(result).toMatchObject({
			ok: true,
			data: {
				items: [
					expect.objectContaining({
						id: 1,
						title: "John's birthday",
						at: { month: 5, day: 24 },
						metadata: { person: "John", birth_year: 1986 },
					}),
				],
			},
		})
	})

	it("shows, changes, and removes event items", async () => {
		await tool("event_item_add").execute({
			title: "Appointment",
			at: { year: 2026, month: 5, day: 28, hour: 10 },
		})

		const shown = await tool("event_item_show").execute({ id: 1 })
		expect(shown).toMatchObject({
			ok: true,
			data: {
				item: expect.objectContaining({
					id: 1,
					title: "Appointment",
				}),
			},
		})

		const updated = await tool("event_item_change").execute({
			id: 1,
			title: "Moved appointment",
			description: "Bring papers",
			until: { year: 2026, month: 5, day: 28, hour: 11 },
		})
		expect(updated).toMatchObject({
			ok: true,
			data: {
				item: expect.objectContaining({
					id: 1,
					title: "Moved appointment",
					description: "Bring papers",
					until: { year: 2026, month: 5, day: 28, hour: 11 },
				}),
			},
		})

		const deleted = await tool("event_item_remove").execute({ id: 1 })
		expect(deleted).toMatchObject({ ok: true, data: { id: 1, deleted: true } })
	})
})
