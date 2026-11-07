import { expect, it } from "vitest"
import { createEventStore } from "./store"

it("keeps first-store preparation ahead of a later query", async () => {
	const events = createEventStore(":memory:")
	try {
		const created = events.createItem({ title: "First", at: "2026-01-01 09:00" })
		const reading = events.queryOccurrences({ from: "2026-01-01", to: "2026-01-02" })
		await created
		expect((await reading).occurrences.map((row) => row.title)).toEqual(["First"])
	} finally {
		events.close()
	}
})

it("lets a synchronous read follow a first async write without deadlock", async () => {
	const events = createEventStore(":memory:")
	try {
		const created = events.createItem({ title: "First", at: "2026-01-01 09:00" })
		// Normalization yields to reads. The creation's promise is its publication
		// boundary; reading before it settles must remain usable without waiting.
		const duringCreation = events.getItem(1)
		expect(duringCreation === null || duringCreation.title === "First").toBe(true)
		await created
		expect(events.getItem(1)?.title).toBe("First")
	} finally {
		events.close()
	}
})

// The predecessor's single agenda pipe captures both sources when a query is
// admitted, before later same-host edits. Moving to Core must retain that order.
it("captures calendar input before a later same-host edit", async () => {
	const events = createEventStore(":memory:")
	try {
		await events.createItem({ title: "Original", at: "2026-01-01 09:00" })
		for (let turn = 0; turn < 20; turn++) {
			const title = `Before ${turn}`
			await events.updateItem(1, { title })
			const reading = events.queryOccurrences({ from: "2026-01-01", to: "2026-01-02" })
			await events.updateItem(1, { title: `After ${turn}` })
			const page = await reading
			expect(page.occurrences.map((row) => row.title)).toEqual([title])
		}
	} finally {
		events.close()
	}
})
