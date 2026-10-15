import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createTodoStore } from "./store"
import { TodoFileStore, outboxRelativePath } from "./file-store"
import { parseTodoOutbox } from "./outbox-records"
import { createAutomationEventDispatcher } from "../automations/dispatcher"

const fault = vi.hoisted(() => ({ before: "", after: "" }))
vi.mock("../files/atomic.ts", async () => {
	const actual = await vi.importActual<typeof import("../files/atomic.ts")>("../files/atomic.ts")
	return {
		...actual,
		writeAtomicFile: (...args: Parameters<typeof actual.writeAtomicFile>) => {
			if (fault.before && args[0].endsWith(fault.before)) throw new Error("disk temporarily unavailable")
			actual.writeAtomicFile(...args)
			if (fault.after && args[0].endsWith(fault.after))
				throw new Error("directory flush interrupted after publication")
		},
	}
})
vi.mock("node:fs", async () => {
	const actual = await vi.importActual<typeof import("node:fs")>("node:fs")
	return { ...actual, openSync: vi.fn(actual.openSync) }
})

let root: string
beforeEach(() => {
	root = fs.mkdtempSync(join(tmpdir(), "todo-files-"))
})
afterEach(() => {
	fault.before = fault.after = ""
	vi.useRealTimers()
	vi.restoreAllMocks()
	vi.clearAllMocks()
	fs.rmSync(root, { recursive: true, force: true })
})

describe("file todo durability", () => {
	it("resumes fresh initialization after an interruption before its guard", () => {
		fault.before = "/initialized"
		expect(() => createTodoStore(root).queryPage()).toThrow("unavailable")
		fault.before = ""
		expect(createTodoStore(root).createItem({ title: "After restart" }).id).toBe(1)
	})

	it("maintains dependency and recurrence neighbors without scanning unrelated archived tasks", () => {
		const store = createTodoStore(root)
		const a = store.createItem({ title: "A" })
		const b = store.createItem({ title: "B" })
		const dependent = store.createItem({ title: "Archived", archived: true, dependencyIds: [a.id] })
		store.updateItem(dependent.id, { dependencyIds: [b.id] })
		store.deleteItem(a.id)
		expect(store.getItem(dependent.id)?.dependencyIds).toEqual([b.id])
		const restarted = createTodoStore(root)
		restarted.deleteItem(b.id)
		expect(restarted.getItem(dependent.id)?.dependencyIds).toEqual([])
		expect(restarted.getItem(dependent.id)?.archivedAt).not.toBeNull()
	})
	it("keeps completed tasks active, archives by UTC year, and restores stable IDs after restart", () => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date("2026-12-31T23:30:00Z"))
		const store = createTodoStore(root)
		const item = store.createItem({ title: "Task", done: true, metadata: { nested: [1, { a: "b" }] } })
		expect(fs.existsSync(join(root, `active/${item.id}.json`))).toBe(true)
		store.updateItem(item.id, { archived: true })
		expect(fs.existsSync(join(root, `archived/2026/${item.id}.json`))).toBe(true)
		expect(fs.existsSync(join(root, `active/${item.id}.json.bak`))).toBe(false)
		const restarted = createTodoStore(root)
		expect(restarted.updateItem(item.id, { archived: false })).toMatchObject({ ...item, updatedAt: Date.now() })
		expect(restarted.queryItems()).toHaveLength(1)
		for (const name of [
			"state.json",
			"state.json.bak",
			"initialized",
			`active/${item.id}.json`,
			`active/${item.id}.json.bak`,
		])
			expect(fs.statSync(join(root, name)).mode & 0o777).toBe(0o600)
		expect(fs.readdirSync(join(root, "operations"))).toEqual([])
	})

	it("does not open unrelated archived bodies during active reads, edits, completion or creation", () => {
		const store = createTodoStore(root)
		for (let i = 0; i < 12; i++) store.createItem({ title: `Historical ${i}`, archived: true })
		const active = store.createItem({ title: "Active" })
		vi.mocked(fs.openSync).mockClear()
		store.queryPage()
		store.getItem(active.id)
		store.updateItem(active.id, { title: "Edited", done: true })
		store.createItem({ title: "Another" })
		store.deleteItem(active.id)
		const paths = vi.mocked(fs.openSync).mock.calls.map(([path]) => String(path))
		expect(paths.some((path) => /archived\/\d{4}\/\d+\.json/.test(path))).toBe(false)
	})

	it("pages in global order with unchanged filters and accepts external edits without a watcher", () => {
		const store = createTodoStore(root)
		for (let i = 0; i < 24; i++)
			store.createItem({
				title: `Page ${i}`,
				sortOrder: 24 - i,
				done: i % 3 === 0,
				archived: true,
				tags: ["search"],
			})
		const expected = store.queryItems({ archived: true, query: "page search" }).map((item) => item.id)
		const ids: number[] = []
		let cursor: string | undefined
		do {
			const page = store.queryPage({ archived: true, query: "page search", limit: 5, cursor })
			expect(page.items.length).toBeLessThanOrEqual(5)
			ids.push(...page.items.map((item) => item.id))
			cursor = page.nextCursor ?? undefined
		} while (cursor)
		expect(ids).toEqual(expected)
		const firstPage = store.queryPage({ archived: true, limit: 1 })
		expect(() => store.queryPage({ archived: false, cursor: firstPage.nextCursor! })).toThrow("cursor")
		const item = store.createItem({ title: "Original" })
		const path = join(root, `active/${item.id}.json`)
		const record = JSON.parse(fs.readFileSync(path, "utf8")) as Record<string, unknown>
		fs.writeFileSync(path, JSON.stringify({ ...record, title: "Manually changed" }))
		expect(store.getItem(item.id)?.title).toBe("Manually changed")
	})

	it("recovers an interrupted recurrence operation after restart without duplicate successors or events", () => {
		vi.spyOn(console, "warn").mockImplementation(() => undefined)
		const store = createTodoStore(root)
		const item = store.createItem({
			title: "Daily",
			dueAt: { year: 2026, month: 3, day: 28, hour: 9, timeZone: "Europe/Athens" },
			recurrence: { "@type": "RecurrenceRule", frequency: "daily", count: 2 },
		})
		fault.before = "/active/2.json"
		expect(store.updateItem(item.id, { done: true })?.done).toBe(true)
		expect(store.getSuccessor(item.id)?.id).toBe(2)
		expect(fs.readdirSync(join(root, "operations"))).toHaveLength(2)
		fault.before = ""
		const restarted = createTodoStore(root)
		expect(restarted.snapshotItems()).toHaveLength(2)
		restarted.updateItem(item.id, { done: false })
		restarted.updateItem(item.id, { done: true })
		expect(restarted.snapshotItems()).toHaveLength(2)
		expect(restarted.getSuccessor(item.id)?.dueAt).toEqual({
			year: 2026,
			month: 3,
			day: 29,
			hour: 9,
			timeZone: "Europe/Athens",
		})
		expect(
			restarted.outbox
				.pending()
				.filter((entry) => entry.event.payload.event === "created" && entry.event.payload.todoId === 2),
		).toHaveLength(1)
		expect(fs.readdirSync(join(root, "operations"))).toEqual([])
	})

	it("retries an interrupted archive move and returns one logical task while recovery is pending", () => {
		vi.useFakeTimers()
		vi.spyOn(console, "warn").mockImplementation(() => undefined)
		const store = createTodoStore(root)
		const item = store.createItem({ title: "Move" })
		const remove = store.files.remove.bind(store.files)
		vi.spyOn(store.files, "remove").mockImplementation((path) => {
			if (path === `active/${item.id}.json`) throw new Error("temporarily busy")
			remove(path)
		})
		store.updateItem(item.id, { archived: true })
		expect(store.queryPage({ archived: "all" }).items).toHaveLength(1)
		expect(store.queryPage().items).toHaveLength(0)
		expect(() => store.createItem({ title: "Wait" })).toThrow("recovery")
		vi.restoreAllMocks()
		vi.advanceTimersByTime(3001)
		expect(store.queryPage({ archived: true }).items).toHaveLength(1)
		expect(fs.existsSync(join(root, `active/${item.id}.json`))).toBe(false)
		expect(fs.readdirSync(join(root, "operations"))).toEqual([])
	})

	it("finishes interrupted dependency cleanup and deletion without resurrecting recovery copies", () => {
		vi.spyOn(console, "warn").mockImplementation(() => undefined)
		const store = createTodoStore(root)
		const dependency = store.createItem({ title: "Dependency" })
		const dependent = store.createItem({
			title: "Historical dependent",
			archived: true,
			dependencyIds: [dependency.id],
		})
		const remove = store.files.remove.bind(store.files)
		vi.spyOn(store.files, "remove").mockImplementation((path) => {
			if (path === `active/${dependency.id}.json`) {
				fs.rmSync(join(root, path))
				throw new Error("interrupted before removing backup")
			}
			remove(path)
		})
		expect(store.deleteItem(dependency.id)).toBe(true)
		expect(store.getItem(dependency.id)).toBeNull()
		const restarted = createTodoStore(root)
		expect(restarted.getItem(dependency.id)).toBeNull()
		expect(restarted.getItem(dependent.id)?.dependencyIds).toEqual([])
		expect(restarted.deleteItem(dependency.id)).toBe(false)
		expect(fs.existsSync(join(root, `active/${dependency.id}.json.bak`))).toBe(false)
		expect(fs.readdirSync(join(root, "operations"))).toEqual([])
	})

	it("rejects an unpublished operation, but accounts for a published operation even if its flush fails", () => {
		vi.spyOn(console, "warn").mockImplementation(() => undefined)
		const store = createTodoStore(root)
		store.queryPage()
		const write = store.files.records.write.bind(store.files.records)
		vi.spyOn(store.files.records, "write").mockImplementation((path, ...args) => {
			if (path.startsWith("operations/")) throw new Error("before publication")
			return write(path, ...args)
		})
		expect(() => store.createItem({ title: "Not visible" })).toThrow("before publication")
		expect(store.snapshotItems()).toEqual([])
		vi.restoreAllMocks()
		fault.after = ".json.bak"
		const item = store.createItem({ title: "Published" })
		expect(store.getItem(item.id)?.title).toBe("Published")
		fault.after = ""
		const restarted = createTodoStore(root)
		expect(restarted.getItem(item.id)).toEqual(item)
		expect(restarted.outbox.pending()).toHaveLength(1)
	})

	it("retains damaged task files, isolates unreadable tasks in pages, and refuses incomplete snapshots", () => {
		const store = createTodoStore(root)
		const good = store.createItem({ title: "Readable" })
		const bad = store.createItem({ title: "Recoverable" })
		const path = `active/${bad.id}.json`
		fs.writeFileSync(join(root, path), "damaged")
		expect(createTodoStore(root).getItem(bad.id)?.title).toBe("Recoverable")
		store.updateItem(bad.id, { title: "Repaired" })
		expect(fs.readdirSync(join(root, "active")).some((name) => name.endsWith(".damaged"))).toBe(true)
		fs.writeFileSync(join(root, path), "damaged")
		fs.writeFileSync(join(root, path + ".bak"), "damaged")
		const restarted = createTodoStore(root)
		const page = restarted.queryPage()
		expect(page.items.map((item) => item.id)).toEqual([good.id])
		expect(page.warnings).toHaveLength(1)
		expect(() => restarted.snapshotItems()).toThrow("unavailable")
		fs.renameSync(join(root, "active"), join(root, "temporarily-offline"))
		expect(() => restarted.queryPage()).toThrow("directory unavailable")
		fs.renameSync(join(root, "temporarily-offline"), join(root, "active"))
		expect(restarted.queryPage().items).toHaveLength(1)
	})

	it("never resets damaged allocation state or reuses deleted and reserved IDs", () => {
		const store = createTodoStore(root)
		const item = store.createItem({ title: "Old" })
		store.deleteItem(item.id)
		const reserved = store.files.allocate(5)
		const restarted = createTodoStore(root)
		expect(restarted.createItem({ title: "New" }).id).toBeGreaterThan(reserved.at(-1)!)
		fs.writeFileSync(join(root, "state.json"), "bad")
		expect(() => createTodoStore(root).createItem({ title: "Must wait" })).toThrow("allocation")
		expect(fs.readFileSync(join(root, "state.json"), "utf8")).toBe("bad")
	})

	it("refuses task symlinks and invalid JSON filenames rather than exporting a falsely empty snapshot", () => {
		const store = createTodoStore(root)
		const item = store.createItem({ title: "Original" })
		const primary = join(root, `active/${item.id}.json`)
		fs.renameSync(primary, join(root, "outside.json"))
		fs.rmSync(primary + ".bak")
		fs.symlinkSync(join(root, "outside.json"), primary)
		expect(() => createTodoStore(root).snapshotItems()).toThrow("unavailable")
		fs.rmSync(primary)
		fs.writeFileSync(join(root, "active/renamed.json"), "{}")
		expect(store.queryPage().warnings).toHaveLength(1)
		expect(() => store.snapshotItems()).toThrow("filename")
	})

	it("does not silently initialize over an unmigrated database", () => {
		const legacy = join(root, "todos.sqlite")
		fs.writeFileSync(legacy, "legacy")
		const files = new TodoFileStore(join(root, "shared/todos"), legacy)
		expect(() => files.ensure()).toThrow("migration is required")
		expect(fs.existsSync(join(root, "shared/todos"))).toBe(false)
	})
})

describe("file todo automation outbox", () => {
	it("persists deduplication, retries and delivered acknowledgements across restart", () => {
		const store = createTodoStore(root)
		const event = { id: "todo:test", kind: "todo" as const, occurredAt: 1000, payload: { event: "due" } }
		expect(store.outbox.enqueue(event, 1000)).toBe(true)
		expect(store.outbox.enqueue(event, 2000)).toBe(false)
		expect(() => store.outbox.enqueue({ ...event, payload: { event: "different" } })).toThrow("conflict")
		expect(store.outbox.failed(event.id, "temporary", 1000)).toBe(2000)
		const restarted = createTodoStore(root)
		expect(restarted.outbox.pending(1999)).toEqual([])
		expect(restarted.outbox.pending(2000)[0]).toMatchObject({
			attempts: 1,
			lastError: "temporary",
			nextAttemptAt: 2000,
		})
		expect(restarted.outbox.delivered(event.id, 2000)).toBe(true)
		expect(createTodoStore(root).outbox.pending(3000)).toEqual([])
		expect(restarted.outbox.has(event.id)).toBe(true)
		expect(restarted.outbox.prune(2001)).toBe(1)
		expect(restarted.outbox.has(event.id)).toBe(false)
	})

	it("replaying an interrupted event operation preserves its later delivered receipt", () => {
		const store = createTodoStore(root)
		store.createItem({ title: "Receipt" })
		const [entry] = store.outbox.pending()
		store.outbox.delivered(entry.event.id)
		store.files.commit([], [], [entry])
		expect(store.files.records.read(outboxRelativePath(entry.event.id), parseTodoOutbox).deliveredAt).not.toBeNull()
		expect(store.outbox.pending()).toEqual([])
	})

	it("dispatches from files and retries evaluation without touching a todo database", async () => {
		let now = 1000
		const store = createTodoStore(root)
		store.outbox.enqueue({ id: "dispatch:test", kind: "todo", occurredAt: now, payload: {} }, now)
		const evaluate = vi.fn().mockRejectedValueOnce(new Error("try again")).mockResolvedValue({})
		const dispatcher = createAutomationEventDispatcher({
			sources: () => [{ name: "todos", outbox: store.outbox }],
			evaluate,
			now: () => now,
			onError: () => undefined,
			reconcileCommands: () => ({ expired: 0, settled: 0 }),
		})
		try {
			await dispatcher.start()
			expect(evaluate).toHaveBeenCalledTimes(1)
			now = 2000
			await dispatcher.drainNow()
			expect(evaluate).toHaveBeenCalledTimes(2)
			expect(store.outbox.pending(now)).toEqual([])
			expect(fs.existsSync(join(root, "todos.sqlite"))).toBe(false)
		} finally {
			await dispatcher.stop()
		}
	})
})
