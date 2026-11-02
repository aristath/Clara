import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createHash } from "node:crypto"
import {
	mkdtempSync,
	rmSync,
	readFileSync,
	writeFileSync,
	readdirSync,
	renameSync,
	mkdirSync,
	readlinkSync,
	existsSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createEventStore, type EventHandle } from "../events/store"
import { calendarQuery } from "../events/engine"
import { syncCalendars, type CalendarSyncConfig, type SyncRemote } from "./sync"

const transport = vi.hoisted(() => ({ afterStep: undefined as (() => Promise<void>) | undefined, loseReply: "" }))
vi.mock("../core/agenda-engine", async (original) => {
	const actual = await original<typeof import("../core/agenda-engine")>()
	return {
		...actual,
		agendaQueryAsync: async <T>(q: Record<string, unknown>): Promise<T> => {
			const reply = await actual.agendaQueryAsync<T>(q)
			if (q.domain === "calendar-sync" && q.op === transport.loseReply) {
				transport.loseReply = ""
				throw new Error("Lost native reply")
			}
			if (q.domain === "calendar-sync" && q.op === "step" && transport.afterStep) {
				const edit = transport.afterStep
				transport.afterStep = undefined
				await edit()
			}
			return reply
		},
	}
})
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
	transport.afterStep = undefined
	transport.loseReply = ""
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

it.each(["interrupted", "incomplete acknowledgement"])(
	"finishes a partly written recurring series after %s",
	async (failure) => {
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
				const result = await remote.write(calendar, uid, expected, [changed])
				if (failure === "interrupted") throw new Error("interrupted before writing exception")
				return result
			},
		}
		expect((await sync(partial))[0]).toContain(
			failure === "interrupted" ? "interrupted" : "complete requested series",
		)
		expect(readLink(linkFiles()[0]).pending).toBeDefined()
		store.close()
		store = createEventStore(join(root, "events"))
		expect(await sync()).toEqual([])
		expect([...remoteItems.values()][0]).toHaveLength(2)
		expect(store.getItem(local.id)?.exceptions).toHaveLength(1)
	},
)

it("does not acknowledge a local edit made while an import is completing", async () => {
	await remoteEvent("cloud", "Initial")
	await sync()
	const local = store.snapshotItems()[0]
	await remoteEvent("cloud", "Imported update", Date.now() - 1000)
	transport.afterStep = async () => {
		await store.updateItem(local.id, { title: "New local edit" })
	}
	expect(await sync()).toEqual([])
	expect(store.getItem(local.id)?.title).toBe("New local edit")
	expect(await sync()).toEqual([])
	expect(remoteItems.get("cloud")![0]).toContain("SUMMARY:New local edit")
})

function readLink(file: string) {
	return (JSON.parse(readFileSync(file, "utf8")) as { link: { localId: number | null; pending?: unknown } }).link
}
function linkFiles() {
	return readdirSync(path).flatMap((folder) =>
		readdirSync(join(path, folder)).map((name) => join(path, folder, name)),
	)
}
it("keeps damaged and missing observed links isolated while healthy events synchronize", async () => {
	await store.createItem(event)
	const healthy = await store.createItem({ ...event, title: "Healthy" })
	await sync()
	const damaged = linkFiles().find((file) => readLink(file).localId === 1)!
	const original = readFileSync(damaged, "utf8")
	writeFileSync(damaged, "damaged")
	await store.updateItem(healthy.id, { title: "Healthy changed" })
	expect((await sync()).join(" ")).toContain("Unreadable event JSON")
	expect([...remoteItems.values()].some((components) => components[0].includes("SUMMARY:Healthy changed"))).toBe(true)
	expect(readFileSync(damaged, "utf8")).toBe("damaged")
	rmSync(damaged)
	expect((await sync()).join(" ")).toContain("unavailable")
	expect(existsSync(damaged)).toBe(false)
	writeFileSync(damaged, original)
	expect(await sync()).toEqual([])
})
it("refuses a missing or replaced observed directory and resumes when it is restored", async () => {
	await store.createItem(event)
	await sync()
	const retained = path + "-retained"
	renameSync(path, retained)
	try {
		const before = writes
		expect((await sync()).length).toBeGreaterThan(0)
		mkdirSync(path)
		expect((await sync()).join(" ")).toContain("directory changed")
		expect(writes).toBe(before)
	} finally {
		rmSync(path, { recursive: true, force: true })
		renameSync(retained, path)
	}
	expect(await sync()).toEqual([])
})
it.each(["step", "ack"])("recovers a lost %s reply without duplicate remote creates", async (op) => {
	await store.createItem(event)
	transport.loseReply = op
	expect((await sync()).join(" ")).toContain("Lost native reply")
	expect(await sync()).toEqual([])
	expect(remoteItems.size).toBe(1)
	expect(store.snapshotItems()).toHaveLength(1)
	expect(writes).toBe(1)
})
it("retains pending writes through actual native-worker interruption", async () => {
	await store.createItem(event)
	let killed = false
	const interrupted: SyncRemote = {
		...remote,
		write: async (...args) => {
			const result = await remote.write(...args)
			if (!killed) {
				const target = join(process.cwd(), ".bin/agenda")
				const pids = readdirSync("/proc")
					.filter((id) => /^\d+$/.test(id))
					.filter((id) => {
						try {
							return (
								readlinkSync(`/proc/${id}/exe`) === target &&
								/^PPid:\s+(\d+)/m.exec(readFileSync(`/proc/${id}/status`, "utf8"))?.[1] ===
									String(process.pid)
							)
						} catch {
							return false
						}
					})
				expect(pids).toHaveLength(1)
				process.kill(Number(pids[0]), "SIGKILL")
				killed = true
			}
			return result
		},
	}
	expect((await sync(interrupted)).length).toBeGreaterThan(0)
	expect(await sync()).toEqual([])
	expect(remoteItems.size).toBe(1)
	expect(writes).toBe(1)
})
it("preserves pending intent when the remote acknowledgement is malformed", async () => {
	await store.createItem(event)
	const broken: SyncRemote = {
		...remote,
		write: async (...args) => ({ ...(await remote.write(...args)), components: [17] as unknown as string[] }),
	}
	expect((await sync(broken)).join(" ")).toContain("Invalid Evolution write response")
	expect(readLink(linkFiles()[0]).pending).toBeDefined()
	expect(await sync()).toEqual([])
	expect(writes).toBe(1)
})
it("cancellation after an accepted remote effect still saves its acknowledgement", async () => {
	await store.createItem(event)
	const controller = new AbortController()
	const cancelled: SyncRemote = {
		...remote,
		write: async (...args) => {
			const result = await remote.write(...args)
			controller.abort()
			return result
		},
	}
	expect(await syncCalendars(config, cancelled, { store, path, signal: controller.signal })).toEqual([])
	expect(readLink(linkFiles()[0]).pending).toBeUndefined()
	expect(await sync()).toEqual([])
	expect(writes).toBe(1)
})
it("cancellation after preparation retains the pending effect without sending it", async () => {
	await store.createItem(event)
	const controller = new AbortController()
	transport.afterStep = () => {
		controller.abort()
		return Promise.resolve()
	}
	expect(await syncCalendars(config, remote, { store, path, signal: controller.signal })).toEqual([])
	expect(writes).toBe(0)
	expect(readLink(linkFiles()[0]).pending).toBeDefined()
	expect(await sync()).toEqual([])
	expect(writes).toBe(1)
})

it("rejects missing acknowledgement fields without clearing pending intent", async () => {
	await store.createItem(event)
	const missing: SyncRemote = {
		...remote,
		write: async (...args) => {
			const result = await remote.write(...args)
			return { components: result.components } as Awaited<ReturnType<SyncRemote["write"]>>
		},
	}
	expect((await sync(missing)).join(" ")).toContain("Invalid Evolution write response")
	expect(readLink(linkFiles()[0]).pending).toBeDefined()
	expect(await sync()).toEqual([])
	expect(writes).toBe(1)
})
it("does not export an event explicitly associated with an empty calendar identifier", async () => {
	await store.createItem({ ...event, metadata: { calendarSync: { calendar: "" } } })
	expect(await sync()).toEqual([])
	expect(writes).toBe(0)
})

it("does not acknowledge a create when the remote reports no stored event", async () => {
	await store.createItem(event)
	const empty: SyncRemote = { ...remote, write: () => Promise.resolve({ version: null, components: [] }) }
	expect((await sync(empty)).join(" ")).toContain("complete requested series")
	expect(readLink(linkFiles()[0]).pending).toBeDefined()
	expect(await sync()).toEqual([])
	expect(writes).toBe(1)
	expect(remoteItems.size).toBe(1)
})
it("recognizes a provider-normalized complete write after its receipt was lost", async () => {
	await store.createItem(event)
	const normalized: SyncRemote = {
		...remote,
		async write(calendar, uid, expected, components) {
			await remote.write(
				calendar,
				uid,
				expected,
				components.map((component) =>
					component.replace(
						"END:VEVENT",
						"STATUS:CONFIRMED\r\nTRANSP:OPAQUE\r\nLOCATION:\r\nX-EVOLUTION-CALDAV-ETAG:provider-version\r\nEND:VEVENT",
					),
				),
			)
			throw new Error("lost provider receipt")
		},
	}
	expect((await sync(normalized)).join(" ")).toContain("lost provider receipt")
	expect(await sync()).toEqual([])
	expect(writes).toBe(1)
	expect(readLink(linkFiles()[0]).pending).toBeUndefined()
})
it("reconciles a lost deletion receipt without repeating the deletion", async () => {
	const local = await store.createItem(event)
	await sync()
	store.deleteItem(local.id)
	const lost: SyncRemote = {
		...remote,
		async write(...args) {
			await remote.write(...args)
			throw new Error("lost deletion receipt")
		},
	}
	expect((await sync(lost)).join(" ")).toContain("lost deletion receipt")
	expect(await sync()).toEqual([])
	expect(writes).toBe(2)
	expect(remoteItems.size).toBe(0)
	expect(store.snapshotItems()).toEqual([])
})

it("accepts a successful provider receipt retaining a nominal detached occurrence", async () => {
	await store.createItem({ ...event, recurrence: { "@type": "RecurrenceRule", frequency: "daily", count: 3 } })
	const retained: SyncRemote = {
		...remote,
		async write(calendar, uid, expected, components) {
			const nominal = components[0]
				.replace(/DTSTART:[^\r\n]+/, "RECURRENCE-ID:20261030T100000Z\r\nDTSTART:20261030T100000Z")
				.replace(/DTEND:[^\r\n]+/, "DTEND:20261030T110000Z")
				.replace(/RRULE:[^\r\n]+\r\n/, "")
			return remote.write(calendar, uid, expected, [...components, nominal])
		},
	}
	expect(await sync(retained)).toEqual([])
	expect(readLink(linkFiles()[0]).pending).toBeUndefined()
	expect(await sync()).toEqual([])
	expect(writes).toBe(1)
})

it("retains a deletion when a successful-looking receipt still contains the event", async () => {
	const local = await store.createItem(event)
	await sync()
	store.deleteItem(local.id)
	const unchanged: SyncRemote = {
		...remote,
		write: (_calendar, uid) => {
			const components = remoteItems.get(uid)!
			return Promise.resolve({ version: version(components), components })
		},
	}
	expect((await sync(unchanged)).join(" ")).toContain("complete requested series")
	expect(readLink(linkFiles()[0]).pending).toBeDefined()
	expect(await sync()).toEqual([])
	expect(remoteItems.size).toBe(0)
	expect(writes).toBe(2)
})
