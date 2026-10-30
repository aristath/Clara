import {
	mkdtempSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createTodoStore } from "./store"
import { createAutomationEventDispatcher } from "../automations/dispatcher"

let root: string
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "todo-go-files-"))
})
afterEach(() => {
	vi.useRealTimers()
	rmSync(root, { recursive: true, force: true })
})

describe("Go todo storage through Core", () => {
	it("keeps archive IDs, UTC placement and private file permissions", async () => {
		vi.useFakeTimers()
		vi.setSystemTime(new Date("2026-12-31T23:30:00Z"))
		const store = createTodoStore(root)
		const item = await store.createItem({ title: "Task", done: true, metadata: { nested: [1, { a: "b" }] } })
		expect(readdirSync(join(root, "active"))).toEqual([`${item.id}.json`])
		await store.updateItem(item.id, { archived: true })
		expect(readdirSync(join(root, "archived/2026"))).toEqual([`${item.id}.json`])
		const reopened = createTodoStore(root)
		expect(await reopened.updateItem(item.id, { archived: false })).toEqual(item)
		for (const name of ["state.json", "initialized", `active/${item.id}.json`])
			expect(statSync(join(root, name)).mode & 0o777).toBe(0o600)
		expect(readdirSync(join(root, "operations"))).toEqual([])
	})
	it("pages archives in global order and notices valid external edits", async () => {
		const store = createTodoStore(root)
		for (let i = 0; i < 24; i++)
			await store.createItem({
				title: `Page ${i}`,
				sortOrder: 24 - i,
				done: i % 3 === 0,
				archived: true,
				tags: ["search"],
			})
		const expected = store.queryItems({ archived: true, query: "page search" }).map((item) => item.id),
			ids: number[] = []
		let cursor: string | undefined
		do {
			const page = store.queryPage({ archived: true, query: "page search", limit: 5, cursor })
			ids.push(...page.items.map((item) => item.id))
			cursor = page.nextCursor ?? undefined
		} while (cursor)
		expect(ids).toEqual(expected)
		const first = store.queryPage({ archived: true, limit: 1 })
		expect(() => store.queryPage({ archived: false, cursor: first.nextCursor! })).toThrow("cursor")
		const item = await store.createItem({ title: "Original" }),
			path = join(root, `active/${item.id}.json`)
		const record = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
		writeFileSync(path, JSON.stringify({ ...record, title: "Manually changed" }))
		expect(store.getItem(item.id)?.title).toBe("Manually changed")
	})
	it("replays committed operations and preserves an already delivered event receipt", async () => {
		const store = createTodoStore(root),
			item = await store.createItem({ title: "Receipt" })
		const entry = store.outbox.pending()[0]
		store.outbox.delivered(entry.event.id)
		const record = JSON.parse(readFileSync(join(root, `active/${item.id}.json`), "utf8")) as Record<string, unknown>
		const id = "11111111-1111-4111-8111-111111111111"
		writeFileSync(
			join(root, `operations/${id}.json`),
			JSON.stringify({
				revision: 0,
				id,
				createdAt: Date.now(),
				writes: [{ ...record, revision: 1, title: "Recovered" }],
				deletes: [],
				events: [entry],
			}),
		)
		expect(store.getItem(item.id)?.title).toBe("Recovered")
		expect(store.outbox.pending()).toEqual([])
		expect(store.outbox.has(entry.event.id)).toBe(true)
		expect(readdirSync(join(root, "operations"))).toEqual([])
	})
	it("preserves damaged records, warns on partial pages and rejects incomplete snapshots", async () => {
		const store = createTodoStore(root),
			good = await store.createItem({ title: "Readable" }),
			bad = await store.createItem({ title: "Damaged" })
		const path = join(root, `active/${bad.id}.json`)
		writeFileSync(path, "damaged")
		expect(() => store.getItem(bad.id)).toThrow()
		await expect(store.updateItem(bad.id, { title: "Repair" })).rejects.toThrow()
		expect(readFileSync(path, "utf8")).toBe("damaged")
		expect(store.queryPage()).toMatchObject({ items: [good], warnings: [expect.any(String)] })
		expect(() => store.queryItems({ archived: "all" })).toThrow()
		renameSync(join(root, "active"), join(root, "offline"))
		expect(() => store.queryPage()).toThrow("directory unavailable")
	})
	it("rejects symlinks and reports invalid record filenames", async () => {
		const store = createTodoStore(root),
			item = await store.createItem({ title: "Original" }),
			path = join(root, `active/${item.id}.json`)
		renameSync(path, join(root, "outside.json"))
		symlinkSync(join(root, "outside.json"), path)
		expect(() => store.queryItems({ archived: "all" })).toThrow()
		rmSync(path)
		writeFileSync(join(root, "active/renamed.json"), "{}")
		expect(store.queryPage().warnings).toHaveLength(1)
		expect(() => store.queryItems({ archived: "all" })).toThrow("filename")
	})
	it("retains allocation state without reusing deleted IDs", async () => {
		const store = createTodoStore(root),
			item = await store.createItem({ title: "Old" })
		store.deleteItem(item.id)
		expect((await createTodoStore(root).createItem({ title: "New" })).id).toBeGreaterThan(item.id)
		writeFileSync(join(root, "state.json"), "bad")
		await expect(store.createItem({ title: "Wait" })).rejects.toThrow()
		expect(readFileSync(join(root, "state.json"), "utf8")).toBe("bad")
	})
})
describe("Go todo automation outbox", () => {
	it("persists deduplication, retries and acknowledgements", () => {
		const store = createTodoStore(root),
			event = { id: "todo:test", kind: "todo" as const, occurredAt: 1000, payload: { event: "due" } }
		expect(store.outbox.enqueue(event, 1000)).toBe(true)
		expect(store.outbox.enqueue(event, 2000)).toBe(false)
		expect(() => store.outbox.enqueue({ ...event, payload: { event: "different" } })).toThrow("conflict")
		expect(store.outbox.failed(event.id, "temporary", 1000)).toBe(2000)
		expect(store.outbox.nextAttemptAt()).toBe(2000)
		expect(store.outbox.pending(1999)).toEqual([])
		expect(store.outbox.pending(2000)[0]).toMatchObject({
			attempts: 1,
			lastError: "temporary",
			nextAttemptAt: 2000,
		})
		expect(store.outbox.delivered(event.id, 2000)).toBe(true)
		expect(createTodoStore(root).outbox.pending(3000)).toEqual([])
		expect(store.outbox.has(event.id)).toBe(true)
		expect(store.outbox.prune(2001)).toBe(1)
		expect(store.outbox.has(event.id)).toBe(false)
	})
	it("dispatches durable events and retries evaluation through the existing dispatcher", async () => {
		let now = 1000
		const store = createTodoStore(root)
		store.outbox.enqueue({ id: "dispatch:test", kind: "todo", occurredAt: now, payload: {} }, now)
		const evaluate = vi.fn().mockRejectedValueOnce(new Error("try again")).mockResolvedValue({})
		const dispatcher = createAutomationEventDispatcher({
			sources: () => [{ name: "todos", outbox: store.outbox }],
			evaluate,
			now: () => now,
			onError: () => undefined,
			recoverRuns: () => undefined,
		})
		try {
			await dispatcher.start()
			expect(evaluate).toHaveBeenCalledTimes(1)
			now = 2000
			await dispatcher.drainNow()
			expect(evaluate).toHaveBeenCalledTimes(2)
			expect(store.outbox.pending(now)).toEqual([])
		} finally {
			await dispatcher.stop()
		}
	})
})
