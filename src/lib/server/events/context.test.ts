import { describe, expect, it } from "vitest"
import { formatEventContext } from "./context"
import { createEventStore } from "./store"

describe("event context", () => {
	it("formats event occurrences inside the fixed context window", async () => {
		const event = createEventStore(":memory:")
		try {
			const now = Date.UTC(2030, 0, 14, 12, 0, 0)
			await event.createItem({
				title: "Review project",
				description: "Project planning",
				metadata: { project: "project-planning" },
				at: { year: 2030, month: 1, day: 14, hour: 9, minute: 0 },
			})
			await event.createItem({
				title: "Old note",
				at: { year: 2026, month: 4, day: 1 },
			})

			const context = await formatEventContext({
				eventHandle: event,
				now,
			})

			expect(context).toContain("Past:")
			expect(context).toContain("Review project: Project planning")
			expect(context).toContain('metadata={"project":"project-planning"}')
			expect(context).not.toContain("Old note")
		} finally {
			event.close()
		}
	})

	it("expands recurring event occurrences for the fixed context window", async () => {
		const event = createEventStore(":memory:")
		try {
			const now = Date.UTC(2026, 4, 13, 0, 0, 0)
			await event.createItem({
				title: "Second Wednesday",
				at: { year: 2026, month: 1, day: 1, hour: 9, minute: 0 },
				recurrence: {
					"@type": "RecurrenceRule",
					frequency: "monthly",
					byDay: [{ "@type": "NDay", day: "we", nthOfPeriod: 2 }],
				},
			})

			const context = await formatEventContext({
				eventHandle: event,
				now,
			})

			expect(context).toContain("Upcoming:")
			expect(context).toContain("Second Wednesday")
			expect(context).toContain("recurring=true")
			expect(context).toContain('"day":13')
		} finally {
			event.close()
		}
	})

	it("keeps only the nearest ten past and ten upcoming occurrences within two weeks", async () => {
		const event = createEventStore(":memory:")
		try {
			const now = Date.UTC(2030, 0, 14, 12, 0, 0)
			for (let i = 1; i <= 12; i += 1) {
				const index = String(i).padStart(2, "0")
				await event.createItem({
					title: `Past ${index}`,
					at: dateParts(now - i * 60 * 60 * 1000),
				})
				await event.createItem({
					title: `Future ${index}`,
					at: dateParts(now + i * 60 * 60 * 1000),
				})
			}
			await event.createItem({
				title: "Outside past",
				at: dateParts(now - 15 * 24 * 60 * 60 * 1000),
			})
			await event.createItem({
				title: "Outside future",
				at: dateParts(now + 15 * 24 * 60 * 60 * 1000),
			})

			const context = await formatEventContext({
				eventHandle: event,
				now,
			})

			expect(context).toContain("Past 01")
			expect(context).toContain("Past 10")
			expect(context).not.toContain("Past 11")
			expect(context).not.toContain("Past 12")
			expect(context).toContain("Future 01")
			expect(context).toContain("Future 10")
			expect(context).not.toContain("Future 11")
			expect(context).not.toContain("Future 12")
			expect(context).not.toContain("Outside past")
			expect(context).not.toContain("Outside future")
		} finally {
			event.close()
		}
	})
	it("takes the nearest context from a dense series without expanding its history or the whole window", async () => {
		const event = createEventStore(":memory:")
		try {
			await event.createItem({
				title: "Dense schedule",
				at: { year: 2020, month: 1, day: 1 },
				recurrence: { "@type": "RecurrenceRule", frequency: "secondly" },
			})
			const context = await formatEventContext({ eventHandle: event, now: Date.UTC(2026, 0, 1, 0, 0, 5) })
			const rows = context!.split("\n").filter((line) => line.startsWith("- (event_id="))
			expect(rows).toHaveLength(20)
			expect(rows[0]).toContain('"second":4')
			expect(rows[10]).toContain('"second":5')
			expect(rows[19]).toContain('"second":14')
		} finally {
			event.close()
		}
	})
})

function dateParts(ms: number) {
	const date = new Date(ms)
	return {
		year: date.getUTCFullYear(),
		month: date.getUTCMonth() + 1,
		day: date.getUTCDate(),
		hour: date.getUTCHours(),
		minute: date.getUTCMinutes(),
		timeZone: "UTC",
	}
}
