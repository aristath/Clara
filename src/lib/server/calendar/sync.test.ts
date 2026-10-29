import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createEventStore, type EventHandle } from "../events/store"
import { calendarQuery } from "../events/engine"
import { syncCalendars, type CalendarSyncConfig, type SyncRemote } from "./sync"

const config: CalendarSyncConfig = {
	server: "evolution",
	intervalMs: 60000,
	calendars: [{ uid: "main", name: "Main" }],
	defaultCalendar: "main",
}
const event = { title: "Lunch", at: "2026-10-29T12:00", duration: "PT1H" }
let root: string, store: EventHandle, path: string
let remoteItems: Map<string, string[]>, writes: number, writable: boolean
const version = (components: string[]) => createHash("sha256").update(JSON.stringify(components)).digest("hex")
const remote: SyncRemote = {
	snapshot() {
		return Promise.resolve({
			writable,
			events: [...remoteItems].map(([uid, components]) => ({ uid, components, version: version(components) })),
		})
	},
	write(_calendar, uid, expected, components) {
		const current = remoteItems.get(uid)
		if ((current ? version(current) : null) !== expected) throw new Error("concurrent remote edit")
		writes++
		if (components.length) remoteItems.set(uid, components)
		else remoteItems.delete(uid)
		return Promise.resolve({ version: components.length ? version(components) : null, components })
	},
}
const sync = (source = remote) => syncCalendars(config, source, { store, path })
async function remoteEvent(uid: string, title: string, modifiedAt = Date.UTC(2020, 0, 1)) {
	const input = await store.createItem({ ...event, title })
	store.deleteItem(input.id)
	const components = await calendarQuery<string[]>({ operation: "icalEncode", event: input, uid, modifiedAt })
	remoteItems.set(uid, components)
	return components
}
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "clara-sync-test-"))
	store = createEventStore(join(root, "events"))
	path = join(root, "sync")
	remoteItems = new Map()
	writes = 0
	writable = true
})
afterEach(() => {
	store.close()
	rmSync(root, { recursive: true, force: true })
})

describe("two-way calendar sync", () => {
	it("exports local creates, edits and deletions without echoing on repeated passes", async () => {
		const local = await store.createItem(event)
		expect(await sync()).toEqual([])
		expect(remoteItems.size).toBe(1)
		expect(writes).toBe(1)
		expect(await sync()).toEqual([])
		expect(writes).toBe(1)
		await store.updateItem(local.id, { title: "Dinner" })
		expect(await sync()).toEqual([])
		expect([...remoteItems.values()][0][0]).toContain("SUMMARY:Dinner")
		expect(await sync()).toEqual([])
		expect(writes).toBe(2)
		store.deleteItem(local.id)
		expect(await sync()).toEqual([])
		expect(remoteItems.size).toBe(0)
		expect(await sync()).toEqual([])
		expect(writes).toBe(3)
	})
	it("imports remote creates, edits and deletions while preserving custom local metadata", async () => {
		await remoteEvent("cloud", "Imported")
		expect(await sync()).toEqual([])
		let local = store.snapshotItems()[0]
		expect(local.title).toBe("Imported")
		expect(local.metadata.calendarSync).toEqual({ calendar: "main", uid: "cloud" })
		await store.updateItem(local.id, { metadata: { ...local.metadata, custom: "retained" } })
		expect(await sync()).toEqual([])
		await remoteEvent("cloud", "Updated", Date.now() + 10000)
		expect(await sync()).toEqual([])
		local = store.snapshotItems()[0]
		expect(local.title).toBe("Updated")
		expect(local.metadata.custom).toBe("retained")
		remoteItems.delete("cloud")
		expect(await sync()).toEqual([])
		expect(store.snapshotItems()).toEqual([])
	})
	it("uses the latest edit when both copies changed", async () => {
		await remoteEvent("cloud", "Initial")
		await sync()
		const local = store.snapshotItems()[0]
		await store.updateItem(local.id, { title: "Local wins" })
		await remoteEvent("cloud", "Old cloud edit", Date.UTC(2020, 0, 1))
		expect(await sync()).toEqual([])
		expect(remoteItems.get("cloud")![0]).toContain("SUMMARY:Local wins")
		await store.updateItem(local.id, { title: "Older local" })
		await remoteEvent("cloud", "Cloud wins", Date.now() + 10000)
		expect(await sync()).toEqual([])
		expect(store.getItem(local.id)?.title).toBe("Cloud wins")
	})
	it("never interprets failed reads as deletions", async () => {
		await remoteEvent("cloud", "Imported")
		await sync()
		const failed = {
			...remote,
			snapshot: () => Promise.reject(new Error("offline")),
		}
		expect(await sync(failed)).toEqual(["Main: offline"])
		expect(store.snapshotItems()).toHaveLength(1)
		expect(remoteItems.size).toBe(1)
	})
	it("retries a successful write whose acknowledgement was lost without creating duplicates", async () => {
		await store.createItem(event)
		let fail = true
		const lost: SyncRemote = {
			...remote,
			async write(...args) {
				const result = await remote.write(...args)
				if (fail) {
					fail = false
					throw new Error("connection lost")
				}
				return result
			},
		}
		expect((await sync(lost))[0]).toContain("connection lost")
		store.close()
		store = createEventStore(join(root, "events"))
		expect(await sync()).toEqual([])
		expect(remoteItems.size).toBe(1)
		expect(store.snapshotItems()).toHaveLength(1)
		expect(await sync()).toEqual([])
	})
	it("preserves local edits made while a remote write is running", async () => {
		const local = await store.createItem(event)
		const concurrent: SyncRemote = {
			...remote,
			async write(...args) {
				await store.updateItem(local.id, { title: "Edited during write" })
				return remote.write(...args)
			},
		}
		expect(await sync(concurrent)).toEqual([])
		expect(await sync()).toEqual([])
		expect([...remoteItems.values()][0][0]).toContain("SUMMARY:Edited during write")
	})
	it("supports selected read-only calendars without losing unsent edits", async () => {
		writable = false
		await remoteEvent("cloud", "Imported")
		expect(await sync()).toEqual([])
		const local = store.snapshotItems()[0]
		await store.updateItem(local.id, { title: "Keep unsent" })
		expect((await sync())[0]).toContain("read-only")
		expect(store.getItem(local.id)?.title).toBe("Keep unsent")
		expect(writes).toBe(0)
	})
})

it("finishes a partly written recurring series after a restart", async () => {
	const local = await store.createItem({
		...event,
		recurrence: { "@type": "RecurrenceRule", frequency: "daily", count: 3 },
		exceptions: [
			{
				originalStart: Date.UTC(2026, 9, 30, 10),
				replacement: { ...event, title: "Moved", at: "2026-10-30T14:00" },
			},
		],
	})
	const partial: SyncRemote = {
		...remote,
		async write(calendar, uid, expected, components) {
			const master = components.find((component) => !component.includes("RECURRENCE-ID"))!
			// EDS stamps a successful master write later than Clara's original edit.
			const changed = master
				.replace(/LAST-MODIFIED:[^\r\n]+/, "LAST-MODIFIED:20300101T000000Z")
				.replace(
					"END:VEVENT",
					"LOCATION:\r\nSTATUS:CONFIRMED\r\nTRANSP:OPAQUE\r\nX-EVOLUTION-CALDAV-ETAG:provider-version\r\nEND:VEVENT",
				)
			await remote.write(calendar, uid, expected, [changed])
			throw new Error("interrupted before writing exception")
		},
	}
	expect((await sync(partial))[0]).toContain("interrupted")
	store.close()
	store = createEventStore(join(root, "events"))
	expect(await sync()).toEqual([])
	expect([...remoteItems.values()][0]).toHaveLength(2)
	expect(store.getItem(local.id)?.exceptions).toHaveLength(1)
})

it("does not acknowledge a local edit made while an import is completing", async () => {
	await remoteEvent("cloud", "Initial")
	await sync()
	const local = store.snapshotItems()[0]
	await remoteEvent("cloud", "Imported update", Date.now() - 1000)
	const actualUpdate = store.updateItem.bind(store)
	let edited = false
	store.updateItem = async (...args) => {
		const applied = await actualUpdate(...args)
		if (!edited) {
			edited = true
			await actualUpdate(local.id, { title: "New local edit" })
		}
		return applied
	}
	expect(await sync()).toEqual([])
	expect(store.getItem(local.id)?.title).toBe("New local edit")
	expect(await sync()).toEqual([])
	expect(remoteItems.get("cloud")![0]).toContain("SUMMARY:New local edit")
})
