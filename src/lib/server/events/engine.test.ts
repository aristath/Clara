import { expect, it } from "vitest"
import { calendarQuery } from "./engine"
import { createEventStore } from "./store"

it("continues dense pages in instant order without losing events sharing a start", async () => {
	const store = createEventStore(":memory:")
	try {
		for (const title of ["A", "B", "C"])
			await store.createItem({
				title,
				at: { year: 2020, month: 1, day: 1 },
				recurrence: { "@type": "RecurrenceRule", frequency: "secondly" },
			})
		const query = {
			from: { year: 2026, month: 1, day: 1 },
			to: { year: 2026, month: 1, day: 1, hour: 0, minute: 0, second: 2, millisecond: 0 },
			limit: 4,
		}
		const rows = []
		let cursor: string | undefined
		do {
			const page = await store.queryOccurrences({ ...query, cursor })
			rows.push(...page.occurrences)
			cursor = page.nextCursor ?? undefined
		} while (cursor)
		expect(rows.map((row) => row.title)).toEqual(["A", "B", "C", "A", "B", "C", "A", "B", "C"])
		expect(new Set(rows.map((row) => row.itemId + ":" + row.startEpochMs)).size).toBe(9)
	} finally {
		store.close()
	}
})

it("cancels a running dense query while Node remains responsive", async () => {
	const controller = new AbortController()
	let beats = 0
	const interval = setInterval(() => beats++, 1)
	const cancel = setTimeout(() => controller.abort(), 25)
	try {
		await expect(
			calendarQuery(
				{
					operation: "query",
					query: {
						events: [
							{
								id: 1,
								title: "Dense",
								at: { year: 2026, month: 1, day: 1 },
								recurrence: { "@type": "RecurrenceRule", frequency: "secondly" },
							},
						],
						fromMs: Date.UTC(2026, 0, 1),
						toMs: Date.UTC(2027, 0, 1),
						limit: 2_000_000,
					},
				},
				controller.signal,
			),
		).rejects.toThrow("cancelled")
		expect(beats).toBeGreaterThan(0)
	} finally {
		clearInterval(interval)
		clearTimeout(cancel)
	}
})

it("finds durations and renamed occurrence replacements through text search", async () => {
	const store = createEventStore(":memory:")
	try {
		await store.createItem({
			title: "Dinner",
			at: "2026-01-01 09:00",
			duration: "1h",
			recurrence: { frequency: "daily", count: 2 },
			exceptions: [
				{
					originalStart: Date.UTC(2026, 0, 2, 7),
					replacement: { title: "Moved supper", description: "With friends", at: "03/01/2026 18:30" },
				},
			],
		})
		expect(store.queryItems({ query: "PT1H" })).toHaveLength(1)
		expect(store.queryItems({ query: "Moved supper" })).toHaveLength(1)
		const page = await store.queryOccurrences({ query: "Moved supper", from: "2026-01-03", to: "2026-01-03" })
		expect(page.occurrences.map((row) => row.title)).toEqual(["Moved supper"])
	} finally {
		store.close()
	}
})

it("preserves unions of recurrence rules through the store and paging", async () => {
	const store = createEventStore(":memory:")
	try {
		const row = await store.createItem({
			title: "Cooking",
			at: "2026-01-01 09:00",
			recurrence: { frequency: "weekly", byDay: [{ "@type": "NDay", day: "mo" }] },
			inclusionRules: [
				{
					"@type": "RecurrenceRule",
					frequency: "monthly",
					byDay: [{ "@type": "NDay", day: "fr", nthOfPeriod: 1 }],
				},
			],
		})
		expect(store.getItem(row.id)?.inclusionRules).toHaveLength(1)
		const page = await store.queryOccurrences({ from: "2026-01-01", to: "2026-01-31" })
		expect(page.occurrences.map((row) => row.at.day)).toEqual([2, 5, 12, 19, 26])
		await store.updateItem(row.id, { inclusionRules: [] })
		expect(
			(await store.queryOccurrences({ from: "2026-01-01", to: "2026-01-31" })).occurrences.map(
				(row) => row.at.day,
			),
		).toEqual([5, 12, 19, 26])
	} finally {
		store.close()
	}
})

it("cancels occurrence work through agenda while the event store stays usable", async () => {
	const store = createEventStore(":memory:")
	const event = await store.createItem({
		title: "Dense",
		at: "2026-01-01T00:00:00Z",
		recurrence: { frequency: "secondly" },
	})
	const controller = new AbortController()
	let beats = 0
	const interval = setInterval(() => beats++, 1)
	const cancel = setTimeout(() => controller.abort(), 25)
	try {
		await expect(
			store.queryOccurrences({
				from: "2026-01-01",
				to: "2027-01-01",
				limit: 1_000_000,
				signal: controller.signal,
			}),
		).rejects.toThrow("cancelled")
		expect(beats).toBeGreaterThan(0)
		expect(store.getItem(event.id)?.title).toBe("Dense")
		await store.updateItem(event.id, { title: "Still editable" })
		const page = await store.queryOccurrences({
			from: "2026-01-01T00:00:00Z",
			to: "2026-01-01T00:00:01Z",
			limit: 2,
		})
		expect(page.occurrences.map((row) => row.title)).toEqual(["Still editable", "Still editable"])
	} finally {
		clearTimeout(cancel)
		clearInterval(interval)
		store.close()
	}
})

it("returns a rejected promise for a pre-aborted occurrence query", async () => {
	const store = createEventStore(":memory:")
	const controller = new AbortController()
	controller.abort()
	try {
		let query: ReturnType<typeof store.queryOccurrences> | undefined
		expect(() => {
			query = store.queryOccurrences({ from: 0, to: 1, signal: controller.signal })
		}).not.toThrow()
		await expect(query).rejects.toThrow()
	} finally {
		store.close()
	}
})
