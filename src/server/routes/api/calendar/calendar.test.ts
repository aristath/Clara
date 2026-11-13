import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { __setEventHandleForTests, createEventStore, type EventHandle } from "$lib/server/events/store"
import { __setTodoHandleForTests, createTodoStore, type TodoHandle } from "$lib/server/todos/store"
import type { CalendarEntry } from "../../../../../apps/clara-ui/src/browser/index.js"
import { calendarGET as GET } from "../../../test-agenda-api"

interface CalendarPage {
	entries: CalendarEntry[]
	nextCursor: string | null
	truncated: boolean
	timeZone: string
	warnings: string[]
}

let events: EventHandle
let todos: TodoHandle
let todoRoot: string

beforeEach(() => {
	events = createEventStore(":memory:")
	todoRoot = mkdtempSync(join(tmpdir(), "calendar-todos-"))
	todos = createTodoStore(todoRoot)
	__setEventHandleForTests(events)
	__setTodoHandleForTests(todos)
})

afterEach(() => {
	__setEventHandleForTests(null)
	__setTodoHandleForTests(null)
	events.close()
	rmSync(todoRoot, { recursive: true, force: true })
})

function request(url: string) {
	return { url: new URL(url), request: new Request(url) } as unknown as Parameters<typeof GET>[0]
}

describe("calendar route", () => {
	it("returns concrete recurring occurrences and only todos inside the requested window", async () => {
		await events.createItem({
			title: "Standup",
			at: { year: 2026, month: 8, day: 27, hour: 9, timeZone: "UTC" },
			recurrence: { "@type": "RecurrenceRule", frequency: "daily", count: 3 },
		})
		await todos.createItem({ title: "In range", dueAt: { year: 2026, month: 8, day: 28 } })
		await todos.createItem({ title: "Outside", dueAt: { year: 2027, month: 1, day: 1 } })
		const from = Date.UTC(2026, 7, 27)
		const to = Date.UTC(2026, 7, 30)

		const response = await GET(request(`http://test/api/calendar?from=${from}&to=${to}`))
		const body = (await response.json()) as { entries: { id: string; title: string; recurring: boolean }[] }

		expect(body.entries.map((entry) => entry.title)).toEqual(["Standup", "In range", "Standup", "Standup"])
		expect(body.entries.filter((entry) => entry.title === "Standup").map((entry) => entry.id)).toEqual([
			`event:1:${Date.UTC(2026, 7, 27, 9)}`,
			`event:1:${Date.UTC(2026, 7, 28, 9)}`,
			`event:1:${Date.UTC(2026, 7, 29, 9)}`,
		])
		expect(body.entries.every((entry) => entry.title !== "Outside")).toBe(true)
	})

	it("serves healthy entries with warnings when one event is unreadable", async () => {
		const a = await events.createItem({ title: "Damaged", at: { year: 2026, month: 10, day: 15 } })
		await events.createItem({ title: "Healthy", at: { year: 2026, month: 10, day: 15 } })
		writeFileSync(join(events.files.root, `items/0000/${a.id}.json`), "broken")
		const result = (await (await GET(request("http://test/api/calendar"))).json()) as {
			entries: { title: string }[]
			warnings: string[]
		}
		expect(result.entries.map((item) => item.title)).toEqual(["Healthy"])
		expect(result.warnings.length).toBeGreaterThan(0)
	})
	it("cancels date projection work when the HTTP request is aborted", async () => {
		await todos.createItem({ title: "Dated", dueAt: { year: 2026, month: 1, day: 1 } })
		const controller = new AbortController()
		controller.abort()
		const url = new URL("http://test/api/calendar")
		await expect(
			GET({ url, request: new Request(url, { signal: controller.signal }) } as Parameters<typeof GET>[0]),
		).rejects.toThrow()
	})

	it("rejects partial and reversed ranges while allowing long windows", async () => {
		await expect(Promise.resolve().then(() => GET(request("http://test/api/calendar?from=1")))).rejects.toThrow()
		await expect(
			Promise.resolve().then(() => GET(request("http://test/api/calendar?from=2&to=1"))),
		).rejects.toThrow()
		expect((await GET(request(`http://test/api/calendar?from=0&to=${6 * 366 * 24 * 60 * 60 * 1000}`))).ok).toBe(
			true,
		)
	})
})

it("paginates events and todos together, including identical source ids and instants", async () => {
	await events.createItem({
		title: "Every minute",
		at: "2026-01-01T09:00:00Z",
		recurrence: { frequency: "minutely", count: 1001 },
	})
	await todos.createItem({ title: "Same instant", dueAt: "2026-01-01T09:00:00Z" })
	await todos.createItem({ title: "Later todo", dueAt: "2026-01-01T09:01:00Z" })
	const from = Date.UTC(2026, 0, 1),
		to = from + 2 * 86400000
	const entries: { id: string; kind: string; startEpochMs: number }[] = []
	let cursor: string | null = null
	const sizes: number[] = []
	do {
		const response = await GET(
			request(`http://test/api/calendar?from=${from}&to=${to}${cursor ? `&cursor=${cursor}` : ""}`),
		)
		const page = (await response.json()) as CalendarPage
		sizes.push(page.entries.length)
		entries.push(...page.entries)
		cursor = page.nextCursor
	} while (cursor)
	expect(sizes).toEqual([1000, 3])
	expect(entries.filter((row) => row.kind === "todo")).toHaveLength(2)
	expect(new Set(entries.map((row) => row.id)).size).toBe(1003)
	expect(entries.map((row) => row.startEpochMs)).toEqual(entries.map((row) => row.startEpochMs).sort((a, b) => a - b))
	expect(entries.slice(0, 2).map((row) => row.kind)).toEqual(["event", "todo"])
})

it("isolates uninterpretable records without rejecting either calendar query mode", async () => {
	const bad = await events.createItem({ title: "Invalid date", at: "2026-01-01" })
	await events.createItem({ title: "Healthy", at: "2026-01-01" })
	const saved = events.files.get(bad.id)!
	writeFileSync(
		join(events.files.root, `items/0000/${bad.id}.json`),
		JSON.stringify({ ...saved, at: { year: 2026, month: 13, day: 1 } }),
	)
	const broken = await todos.createItem({ title: "Broken todo", dueAt: "2026-01-01" })
	writeFileSync(join(todoRoot, `active/${broken.id}.json`), "broken")
	for (const suffix of ["", `?from=${Date.UTC(2025, 11, 31)}&to=${Date.UTC(2026, 0, 2)}`]) {
		const page = (await (await GET(request("http://test/api/calendar" + suffix))).json()) as CalendarPage
		expect(page.entries.map((row: { title: string }) => row.title)).toEqual(["Healthy"])
		expect(page.warnings).toHaveLength(2)
	}
})

it("understands existing timezone spellings and converts their instants into the application timezone", async () => {
	const todo = await todos.createItem({ title: "Old timezone", dueAt: "2026-01-01 09:00" })
	const stored = JSON.parse(readFileSync(join(todoRoot, `active/${todo.id}.json`), "utf8")) as Record<string, unknown>
	writeFileSync(
		join(todoRoot, `active/${todo.id}.json`),
		JSON.stringify({ ...stored, dueAt: { year: 2026, month: 1, day: 1, hour: 9, timeZone: " utc " } }),
	)
	const page = (await (await GET(request("http://test/api/calendar"))).json()) as CalendarPage
	expect(page.warnings).toEqual([])
	expect(page.entries[0]).toMatchObject({
		at: { hour: 11, timeZone: "Europe/Athens" },
		startEpochMs: Date.UTC(2026, 0, 1, 9),
	})
})

it("interprets date-string HTTP ranges in the configured timezone", async () => {
	await todos.createItem({ title: "Late local date", dueAt: "2026-01-01 23:30" })
	await todos.createItem({ title: "Next local day", dueAt: "2026-01-02 00:30" })
	const page = (await (
		await GET(request("http://test/api/calendar?from=2026-01-01&to=2026-01-01"))
	).json()) as CalendarPage
	expect(page.entries.map((row: { title: string }) => row.title)).toEqual(["Late local date"])
	expect(page.timeZone).toBe("Europe/Athens")
	const mixed = (await (
		await GET(request(`http://test/api/calendar?from=2026-01-01&to=${Date.UTC(2026, 0, 1, 22)}`))
	).json()) as CalendarPage
	expect(mixed.entries.map((row) => row.title)).toEqual(["Late local date"])
})

it("bounds and continues a calendar containing only todos", async () => {
	await todos.createItem({ title: "Due", dueAt: "2026-01-01 09:00" })
	const base = JSON.parse(readFileSync(join(todoRoot, "active/1.json"), "utf8")) as Record<string, unknown>
	for (let id = 2; id <= 1001; id++)
		writeFileSync(join(todoRoot, `active/${id}.json`), JSON.stringify({ ...base, id }))
	const first = (await (await GET(request("http://test/api/calendar"))).json()) as CalendarPage
	expect(first.entries).toHaveLength(1000)
	expect(first.truncated).toBe(true)
	const second = (await (
		await GET(request(`http://test/api/calendar?cursor=${first.nextCursor}`))
	).json()) as CalendarPage
	expect(second.entries.map((row) => row.id)).toEqual(["todo:1001"])
	expect(second.nextCursor).toBeNull()
})
