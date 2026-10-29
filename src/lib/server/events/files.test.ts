import { afterEach, describe, expect, it, vi } from "vitest"
import { mkdtempSync, rmSync, writeFileSync, existsSync, mkdirSync, readdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createEventStore } from "./store"
import { outboxRelativePath } from "./file-store"
import { eventRelativePath } from "./records"

const roots: string[] = []
function root() {
	const path = mkdtempSync(join(tmpdir(), "clara-event-files-"))
	roots.push(path)
	return path
}
const input = {
	title: "Appointment",
	at: { year: 2026, month: 12, day: 31, hour: 23, timeZone: "UTC" },
	duration: "PT2H",
}
afterEach(() => {
	vi.useRealTimers()
	vi.restoreAllMocks()
	for (const path of roots.splice(0)) rmSync(path, { recursive: true, force: true })
})
function damage(path: string) {
	writeFileSync(path, "broken")
}

describe("event files and recovery", () => {
	it("persists IDs and timestamps across reopen, retains arbitrary metadata and finds cross-year overlaps", async () => {
		const path = root()
		const events = createEventStore(path)
		const item = await events.createItem({ ...input, metadata: { nested: { keep: [1, 2] }, location: "Office" } })
		await events.updateItem(item.id, { description: "updated" })
		const stored = events.files.get(item.id)
		expect(existsSync(join(path, "items/0000/1.json"))).toBe(true)
		const reopened = createEventStore(path)
		expect(reopened.files.get(item.id)).toEqual(stored)
		expect(
			(
				await reopened.queryOccurrences({
					from: { year: 2027, month: 1, day: 1 },
					to: { year: 2027, month: 1, day: 2 },
				})
			).occurrences,
		).toHaveLength(1)
		reopened.deleteItem(item.id)
		expect((await reopened.createItem(input)).id).toBe(2)
		expect(createEventStore(path).getItem(item.id)).toBeNull()
	})
	it("reports semantically invalid dates and rules while returning healthy occurrences", async () => {
		const path = root()
		const events = createEventStore(path)
		const brokenDate = await events.createItem(input)
		const brokenRule = await events.createItem(input)
		const healthy = await events.createItem({ ...input, title: "Healthy" })
		for (const [item, patch] of [
			[brokenDate, { at: { year: 2026, month: 13, day: 1 } }],
			[brokenRule, { recurrence: { "@type": "RecurrenceRule", frequency: "daily", interval: -1 } }],
		] as const) {
			writeFileSync(
				join(path, eventRelativePath(item.id)),
				JSON.stringify({ ...events.files.get(item.id), ...patch }),
			)
		}
		const reopened = createEventStore(path)
		const result = await reopened.queryOccurrences({
			from: { year: 2026, month: 12, day: 31 },
			to: { year: 2027, month: 1, day: 2 },
		})
		expect(result.occurrences.map((row) => row.itemId)).toEqual([healthy.id])
		expect(result.warnings).toHaveLength(2)
	})

	it("serializes overlapping callers without losing disjoint edits", async () => {
		const events = createEventStore(root())
		const item = await events.createItem(input)
		await Promise.all([
			Promise.resolve().then(async () => await events.updateItem(item.id, { title: "Changed" })),
			Promise.resolve().then(async () => await events.updateItem(item.id, { description: "Also changed" })),
		])
		expect(events.getItem(item.id)).toMatchObject({ title: "Changed", description: "Also changed" })
		expect(events.outbox.pending()).toHaveLength(3)
	})
	it("isolates unreadable records, retries explicit repairs, and refuses incomplete sync snapshots", async () => {
		vi.useFakeTimers()
		vi.setSystemTime(10000)
		const path = root()
		const events = createEventStore(path)
		const a = await events.createItem(input)
		await events.createItem({ ...input, title: "Healthy" })
		const original = events.files.get(a.id)!
		writeFileSync(join(path, eventRelativePath(a.id)), "broken")
		expect(() => events.getItem(a.id)).toThrow()
		damage(join(path, eventRelativePath(a.id)))
		expect(events.queryItemsResult({}).items).toHaveLength(1)
		expect(() => events.snapshotItems()).toThrow("Complete event snapshot unavailable")
		const cold = createEventStore(path)
		const partial = cold.queryItemsResult({})
		expect(partial.items.map((item) => item.title)).toEqual(["Healthy"])
		expect(partial.warnings.length).toBeGreaterThan(0)
		expect(() => cold.getItem(a.id)).toThrow()
		const repaired = original
		writeFileSync(join(path, eventRelativePath(a.id)), JSON.stringify(repaired))
		vi.advanceTimersByTime(3001)
		expect(cold.snapshotItems()).toHaveLength(2)
	})
	it("does not hide healthy neighbors when a shard contains an invalid filename", async () => {
		const path = root()
		const events = createEventStore(path)
		await events.createItem(input)
		writeFileSync(join(path, "items/0000/wrong.json"), "broken")
		const result = events.queryItemsResult({})
		expect(result.items).toHaveLength(1)
		expect(result.warnings.length).toBeGreaterThan(0)
	})
	it("retains a committed change through publication failure and restart, with one mutation event", async () => {
		vi.useFakeTimers()
		vi.setSystemTime(10000)
		const path = root()
		const events = createEventStore(path)
		const write = events.files.records.write.bind(events.files.records)
		vi.spyOn(events.files.records, "write").mockImplementation((relative, value, parse) => {
			if (relative.startsWith("items/")) throw new Error("disk temporarily unavailable")
			return write(relative, value, parse)
		})
		const item = await events.createItem(input)
		expect(events.getItem(item.id)?.title).toBe("Appointment")
		expect(readdirSync(join(path, "operations")).length).toBeGreaterThan(0)
		await expect((async () => await events.updateItem(item.id, { title: "Wait" }))()).rejects.toThrow(
			"awaiting storage recovery",
		)
		const reopened = createEventStore(path)
		expect(reopened.getItem(item.id)).toEqual(item)
		expect(reopened.outbox.pending()).toHaveLength(1)
		expect(readdirSync(join(path, "operations"))).toEqual([])
		expect(createEventStore(path).outbox.pending()).toHaveLength(1)
	})
	it("recovers a partially removed event after primary deletion", async () => {
		vi.useFakeTimers()
		vi.setSystemTime(10000)
		const path = root()
		const events = createEventStore(path)
		const item = await events.createItem(input)
		const remove = events.files.remove.bind(events.files)
		vi.spyOn(events.files, "remove").mockImplementation((relative) => {
			if (relative.startsWith("items/")) {
				rmSync(join(path, relative))
				throw new Error("interrupted delete")
			}
			remove(relative)
		})
		expect(events.deleteItem(item.id)).toBe(true)
		expect(events.getItem(item.id)).toBeNull()
		const reopened = createEventStore(path)
		expect(reopened.getItem(item.id)).toBeNull()
		expect(
			reopened.outbox
				.pending()
				.map((entry) => entry.event.payload.event)
				.sort(),
		).toEqual(["created", "deleted"])
	})
	it("retries delivery, deduplicates events and preserves receipts through restart and retention", () => {
		const path = root()
		const events = createEventStore(path)
		const event = {
			id: "calendar:starting:1",
			kind: "calendar" as const,
			occurredAt: 1000,
			payload: { event: "starting" },
		}
		expect(events.outbox.enqueue(event, 1000)).toBe(true)
		expect(events.outbox.enqueue(event, 1000)).toBe(false)
		expect(() => events.outbox.enqueue({ ...event, payload: { event: "different" } }, 1000)).toThrow("id_conflict")
		expect(events.outbox.failed(event.id, "retry", 1000)).toBe(2000)
		expect(createEventStore(path).outbox.pending(1999)).toEqual([])
		expect(createEventStore(path).outbox.pending(2000)[0]).toMatchObject({ attempts: 1, lastError: "retry" })
		events.outbox.delivered(event.id, 2100)
		expect(createEventStore(path).outbox.enqueue(event, 3000)).toBe(false)
		expect(events.outbox.prune(2100)).toBe(0)
		expect(events.outbox.prune(2101)).toBe(1)
	})
	it("isolates damaged outbox records while healthy deliveries continue", () => {
		const path = root()
		const events = createEventStore(path)
		events.outbox.enqueue({ id: "bad", kind: "calendar", occurredAt: 1, payload: {} }, 1)
		events.outbox.enqueue({ id: "good", kind: "calendar", occurredAt: 2, payload: {} }, 2)
		damage(join(path, outboxRelativePath("bad")))
		expect(
			createEventStore(path)
				.outbox.pending(10)
				.map((entry) => entry.event.id),
		).toEqual(["good"])
	})
	it("refuses to allocate IDs when the canonical counter is unreadable", async () => {
		const path = root()
		const events = createEventStore(path)
		await events.createItem(input)
		writeFileSync(join(path, "state.json"), "broken")
		await expect((async () => await createEventStore(path).createItem(input))()).rejects.toThrow()
		expect(events.getItem(1)).toBeTruthy()
	})
	it("guards incomplete stores from becoming empty authoritative calendars", () => {
		const path = root()
		mkdirSync(join(path, "shared/events/items/0000"), { recursive: true })
		writeFileSync(join(path, "shared/events/items/0000/1.json"), "broken")
		expect(() => createEventStore(join(path, "shared/events")).queryItems({})).toThrow("incomplete")
	})
})
