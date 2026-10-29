import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { __setEventHandleForTests, createEventStore, type EventHandle } from "../events/store"
import type { ToolResult } from "./types"
import { eventTools } from "./events"

let event: EventHandle

function tool(name: string) {
	const found = eventTools.find((entry) => entry.name === name)
	if (!found) throw new Error(`${name} tool missing`)
	return found
}

describe("event tools", () => {
	beforeEach(() => {
		event = createEventStore(":memory:")
		__setEventHandleForTests(event)
	})

	afterEach(() => {
		__setEventHandleForTests(null)
		event.close()
	})

	it("adds and queries event items by date blobs", async () => {
		const created = await tool("event_item_add").execute({
			title: "Take medication",
			at: { year: 2026, month: 5, day: 28, hour: 9, minute: 0, timeZone: "Europe/Athens" },
			recurrence: { "@type": "RecurrenceRule", frequency: "daily", interval: 2 },
			metadata: { medication: "demo" },
		})

		expect(created).toMatchObject({
			ok: true,
			data: {
				item: expect.objectContaining({
					id: 1,
					title: "Take medication",
					at: { year: 2026, month: 5, day: 28, hour: 9, minute: 0, timeZone: "Europe/Athens" },
					duration: "PT0S",
					recurrence: { "@type": "RecurrenceRule", frequency: "daily", interval: 2 },
				}) as unknown,
			},
		})

		const listed = await tool("event_query").execute({
			from: { year: 2026, month: 5, day: 28, timeZone: "Europe/Athens" },
			to: { year: 2026, month: 6, day: 1, timeZone: "Europe/Athens" },
		})

		expect(listed).toMatchObject({
			ok: true,
			data: {
				occurrences: [
					expect.objectContaining({
						item_id: 1,
						title: "Take medication",
						recurring: true,
						at: { year: 2026, month: 5, day: 28, hour: 9, minute: 0, timeZone: "Europe/Athens" },
					}),
					expect.objectContaining({
						item_id: 1,
						title: "Take medication",
						recurring: true,
						at: { year: 2026, month: 5, day: 30, hour: 9, minute: 0, timeZone: "Europe/Athens" },
					}),
					expect.objectContaining({
						item_id: 1,
						title: "Take medication",
						recurring: true,
						at: { year: 2026, month: 6, day: 1, hour: 9, minute: 0, timeZone: "Europe/Athens" },
					}),
				],
			},
		})
	})

	it("queries event items by text without requiring a date range", async () => {
		await tool("event_item_add").execute({
			title: "John's birthday",
			description: "Turns 40 this year",
			all_day: true,
			at: { month: 5, day: 24, timeZone: "Europe/Athens" },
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
						at: { month: 5, day: 24, timeZone: "Europe/Athens" },
						metadata: { person: "John", birth_year: 1986 },
					}),
				],
			},
		})
	})

	it("shows, changes, and removes event items", async () => {
		await tool("event_item_add").execute({
			title: "Appointment",
			at: { year: 2026, month: 5, day: 28, hour: 10, timeZone: "Europe/Athens" },
		})

		const shown = await tool("event_item_show").execute({ id: 1 })
		expect(shown).toMatchObject({
			ok: true,
			data: {
				item: expect.objectContaining({
					id: 1,
					title: "Appointment",
				}) as unknown,
			},
		})

		const updated = await tool("event_item_change").execute({
			id: 1,
			title: "Moved appointment",
			description: "Bring papers",
			duration: "PT1H",
		})
		expect(updated).toMatchObject({
			ok: true,
			data: {
				item: expect.objectContaining({
					id: 1,
					title: "Moved appointment",
					description: "Bring papers",
					duration: "PT1H",
				}) as unknown,
			},
		})

		const deleted = await tool("event_item_remove").execute({ id: 1 })
		expect(deleted).toMatchObject({ ok: true, data: { id: 1, deleted: true } })
	})

	it("round trips native occurrence edits and continuation pages through the model tools", async () => {
		const at = (day: number) => ({ year: 2026, month: 1, day, hour: 9 })
		const added = await tool("event_item_add").execute({
			title: "Series",
			at: at(1),
			recurrence: { "@type": "RecurrenceRule", frequency: "daily", count: 3 },
			additional_dates: [at(5)],
			excluded_dates: [at(2)],
			exceptions: [
				{
					original_start: Date.UTC(2026, 0, 3, 7),
					replacement: { title: "Moved", at: at(4), duration: "PT1H", all_day: false },
				},
			],
		})
		expect(added).toMatchObject({
			ok: true,
			data: {
				item: {
					additional_dates: [at(5)],
					excluded_dates: [at(2)],
					exceptions: [
						{ original_start: Date.UTC(2026, 0, 3, 7), replacement: { title: "Moved", duration: "PT1H" } },
					],
				},
			},
		})
		const args = { from: at(1), to: at(6), limit: 1 }
		const titles: string[] = []
		let cursor: string | undefined
		do {
			const page = (await tool("event_query").execute({ ...args, cursor })) as ToolResult
			expect(page.ok).toBe(true)
			const data = page.data as {
				next_cursor: string | null
				occurrences: { title: string; original_start_epoch_ms: number }[]
			}
			titles.push(...data.occurrences.map((row) => row.title))
			cursor = data.next_cursor ?? undefined
		} while (cursor)
		expect(titles).toEqual(["Series", "Moved", "Series"])
		await tool("event_item_change").execute({ id: 1, exceptions: [], additional_dates: [], excluded_dates: [] })
		const restored = await tool("event_query").execute({ from: at(1), to: at(6) })
		expect(restored).toMatchObject({
			ok: true,
			data: { next_cursor: null, occurrences: [{ title: "Series" }, { title: "Series" }, { title: "Series" }] },
		})
	})

	it("exposes structured date and recurrence parameter schemas", () => {
		const definition = tool("event_item_add").definition
		if (definition.type !== "function") throw new Error("event_item_add must be a function tool")
		const addTool = definition.function.parameters
		const properties = addTool?.properties as Record<string, unknown>
		const atSchema = properties.at as { anyOf: { properties: Record<string, unknown> }[] }
		const at = atSchema.anyOf[0]
		const recurrence = properties.recurrence as {
			anyOf: { properties?: Record<string, unknown> }[]
		}
		const rule = recurrence.anyOf[0]

		expect(at.properties.year).toMatchObject({ type: "integer", minimum: 1, maximum: 9999 })
		expect(at.properties.month).toMatchObject({ type: "integer", minimum: 1, maximum: 12 })
		expect(rule.properties?.frequency).toMatchObject({
			type: "string",
			enum: ["yearly", "monthly", "weekly", "daily", "hourly", "minutely", "secondly"],
		})
		expect(rule.properties?.byDay).toMatchObject({
			type: "array",
			items: expect.objectContaining({
				properties: expect.objectContaining({
					nthOfPeriod: expect.objectContaining({ type: "integer" }) as unknown,
				}) as unknown,
			}) as unknown,
		})
	})
})

it("accepts date strings and additional inclusion rules through the tool interface", async () => {
	const store = createEventStore(":memory:")
	__setEventHandleForTests(store)
	try {
		await tool("event_item_add").execute({
			title: "Cook",
			at: "2026-01-01 09:00",
			recurrence: { frequency: "weekly", byDay: [{ day: "mo" }] },
			inclusion_rules: [{ frequency: "monthly", byDay: [{ day: "fr", nthOfPeriod: 1 }] }],
			additional_dates: ["31/01/2026 09:00"],
		})
		const result = (await tool("event_query").execute({ from: "2026-01-01", to: "2026-01-31" })) as ToolResult
		expect(
			(result.data as { occurrences: { at: { day: number } }[] }).occurrences.map((row) => row.at.day),
		).toEqual([2, 5, 12, 19, 26, 31])
	} finally {
		__setEventHandleForTests(null)
		store.close()
	}
})
