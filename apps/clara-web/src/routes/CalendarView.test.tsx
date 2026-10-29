// @vitest-environment jsdom
import type { CalendarEntry, CalendarEventInput } from "@clara/shared"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { CalendarView, eventMetadataPayload } from "./CalendarView"

const { list, create, updateEvent, remove, updateTodo, getEvent, preview, listEvents, syncStatus, syncCalendars } =
	vi.hoisted(() => ({
		list: vi.fn(),
		syncStatus: vi.fn(),
		syncCalendars: vi.fn(),
		listEvents: vi.fn(),
		getEvent: vi.fn(),
		preview: vi.fn(),
		create: vi.fn(),
		updateEvent: vi.fn(),
		remove: vi.fn(),
		updateTodo: vi.fn(),
	}))

vi.mock("@/client", () => ({
	clara: {
		calendar: { list, preview, syncStatus, sync: syncCalendars },
		todos: { update: updateTodo },
		events: { create, update: updateEvent, remove, get: getEvent, list: listEvents },
	},
}))

const datedTodo: CalendarEntry = {
	endAt: { year: 2099, month: 8, day: 27 },
	startEpochMs: Date.UTC(2099, 7, 26),
	endEpochMs: Date.UTC(2099, 7, 27),
	originalStartEpochMs: Date.UTC(2099, 7, 26),
	id: "todo:12",
	kind: "todo",
	sourceId: 12,
	title: "Renew passport",
	description: "Bring photographs",
	allDay: true,
	at: { year: 2099, month: 8, day: 26 },
	duration: "PT0S",
	metadata: {},
	recurrence: null,
	recurring: false,
	done: false,
	blocked: false,
	priority: "high",
	tags: ["admin"],
}

const recurringEvent: CalendarEntry = {
	endAt: { year: 2099, month: 8, day: 8, hour: 11, minute: 0, timeZone: "Europe/Athens" },
	startEpochMs: Date.UTC(2099, 7, 8, 7),
	endEpochMs: Date.UTC(2099, 7, 8, 8),
	originalStartEpochMs: Date.UTC(2099, 7, 8, 7),
	id: "event:7:2099-8-8-10-0-0-Europe/Athens",
	kind: "event",
	sourceId: 7,
	title: "Weekly planning",
	description: "Review the week",
	allDay: false,
	at: { year: 2099, month: 8, day: 8, hour: 10, minute: 0, timeZone: "Europe/Athens" },
	seriesAt: { year: 2099, month: 8, day: 1, hour: 10, minute: 0, timeZone: "Europe/Athens" },
	duration: "PT1H",
	metadata: { location: "Studio", reminderMinutesBefore: 15, androidCalendar: { calendarId: 4 } },
	recurrence: {
		"@type": "RecurrenceRule",
		frequency: "weekly",
		count: 6,
		byDay: [{ "@type": "NDay", day: "fr" }],
	},
	recurring: true,
	done: false,
	blocked: false,
	priority: null,
	tags: [],
}

async function flush() {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 30))
	})
}

function click(element: Element | null | undefined) {
	void act(() => element?.dispatchEvent(new MouseEvent("click", { bubbles: true })))
}

describe("CalendarView", () => {
	let view: RenderResult | null = null

	beforeEach(() => {
		syncStatus.mockResolvedValue({
			running: false,
			lastAttemptAt: null,
			lastSuccessAt: null,
			errors: [],
			calendars: [],
		})
		syncCalendars.mockResolvedValue({
			running: false,
			lastAttemptAt: 1,
			lastSuccessAt: 1,
			errors: [],
			calendars: [{ uid: "main", name: "Main" }],
		})
		list.mockResolvedValue({ timeZone: "Europe/Athens", entries: [datedTodo], truncated: false })
		listEvents.mockResolvedValue({ events: [] })
		updateTodo.mockResolvedValue({})
		updateEvent.mockResolvedValue({})
		create.mockResolvedValue({})
		remove.mockResolvedValue({ ok: true })
		getEvent.mockResolvedValue({ ...recurringEvent, id: 7, at: recurringEvent.seriesAt })
		preview.mockResolvedValue({
			startEpochMs: Date.UTC(2099, 7, 1, 7),
			endEpochMs: Date.UTC(2099, 7, 1, 8),
			endAt: { year: 2099, month: 8, day: 1, hour: 11, minute: 0, timeZone: "Europe/Athens" },
			duration: "PT1H",
		})
	})

	afterEach(() => {
		view?.unmount()
		view = null
		vi.restoreAllMocks()
		vi.clearAllMocks()
	})

	async function renderCalendar() {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
		view = await renderUi(
			<QueryClientProvider client={client}>
				<CalendarView />
			</QueryClientProvider>,
		)
		await flush()
	}

	it("shows selected calendars, sync failures and a working sync button", async () => {
		syncStatus.mockResolvedValue({
			running: false,
			lastAttemptAt: 1,
			lastSuccessAt: null,
			errors: ["Evolution disconnected"],
			calendars: [{ uid: "main", name: "Main" }],
		})
		await renderCalendar()
		expect(view!.container.textContent).toContain("Evolution disconnected")
		click([...view!.container.querySelectorAll("button")].find((button) => button.textContent === "Sync calendars"))
		await flush()
		expect(syncCalendars).toHaveBeenCalledOnce()
		expect(view!.container.textContent).not.toContain("Evolution disconnected")
		expect(view!.container.textContent).toContain("Synced")
	})

	it("shows dated todos without treating their priority as calendar meaning", async () => {
		await renderCalendar()
		expect(view!.container.textContent).toContain("Renew passport")
		expect(view!.container.textContent).toContain("Todo")
		expect(view!.container.textContent).not.toContain("high")
		const range = list.mock.calls[0][0] as { from: string; to: string }
		expect(Date.parse(range.to)).toBeGreaterThan(Date.parse(range.from))
		expect(Date.parse(range.to) - Date.parse(range.from)).toBeGreaterThan(2 * 365 * 24 * 60 * 60 * 1000)

		click(view!.container.querySelector('button[aria-label="Complete Renew passport"]'))
		await flush()
		expect(updateTodo).toHaveBeenCalledWith(12, { done: true })
	})

	it("disables completion for blocked todos", async () => {
		list.mockResolvedValue({
			timeZone: "Europe/Athens",
			entries: [{ ...datedTodo, blocked: true }],
			truncated: false,
		})
		await renderCalendar()
		const complete = view!.container.querySelector('button[aria-label="Complete Renew passport"]')
		expect(complete).toHaveProperty("disabled", true)
		expect(view!.container.textContent).toContain("Blocked")
	})

	it("edits a projected occurrence through its original series anchor without flattening metadata", async () => {
		list.mockResolvedValue({ timeZone: "Europe/Athens", entries: [recurringEvent], truncated: false })
		await renderCalendar()
		click(view!.container.querySelector(".calendar-agenda-main"))
		await flush()
		expect(getEvent).toHaveBeenCalledWith(7)
		expect(view!.container.querySelector(".status-banner")?.textContent).toBeUndefined()
		await vi.waitFor(async () => {
			await flush()
			expect(document.body.textContent).toContain("Edit series")
		})
		const start = document.querySelector<HTMLInputElement>('input[type="datetime-local"]')
		expect(start?.value).toBe("2099-08-01T10:00")

		click([...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Save series"))
		await flush()
		expect(updateEvent).toHaveBeenCalledOnce()
		const [id, input] = updateEvent.mock.calls[0] as [number, CalendarEventInput]
		expect(id).toBe(7)
		expect(input.at).toMatchObject({ year: 2099, month: 8, day: 1, hour: 10 })
		expect(input.metadata).toEqual(recurringEvent.metadata)
		expect(input.recurrence).toEqual(recurringEvent.recurrence)
	})

	it("cancels only the selected original occurrence and preserves other exceptions", async () => {
		const other = { originalStart: 1 }
		getEvent.mockResolvedValue({ ...recurringEvent, id: 7, at: recurringEvent.seriesAt, exceptions: [other] })
		list.mockResolvedValue({ timeZone: "Europe/Athens", entries: [recurringEvent], nextCursor: null })
		await renderCalendar()
		click(view!.container.querySelector('button[aria-label="Actions for Weekly planning"]'))
		await flush()
		click(
			[...document.querySelectorAll("[role=menuitem]")].find(
				(item) => item.textContent === "Cancel this occurrence",
			),
		)
		await vi.waitFor(() =>
			expect(updateEvent).toHaveBeenCalledWith(7, {
				exceptions: [other, { originalStart: recurringEvent.originalStartEpochMs }],
			}),
		)
	})
	it("restores an edited occurrence without changing other exceptions", async () => {
		const other = { originalStart: 1 }
		getEvent.mockResolvedValue({
			...recurringEvent,
			id: 7,
			exceptions: [other, { originalStart: recurringEvent.originalStartEpochMs }],
		})
		list.mockResolvedValue({
			timeZone: "Europe/Athens",
			entries: [{ ...recurringEvent, isException: true }],
			nextCursor: null,
		})
		await renderCalendar()
		click(view!.container.querySelector('button[aria-label="Actions for Weekly planning"]'))
		await flush()
		click(
			[...document.querySelectorAll("[role=menuitem]")].find(
				(item) => item.textContent === "Restore original occurrence",
			),
		)
		await vi.waitFor(() => expect(updateEvent).toHaveBeenCalledWith(7, { exceptions: [other] }))
	})
	it("loads the next page without losing earlier rows or duplicating repeated todos", async () => {
		list.mockImplementation(({ cursor }: { cursor?: string }) =>
			Promise.resolve(
				cursor
					? { timeZone: "Europe/Athens", entries: [datedTodo, recurringEvent], nextCursor: null }
					: { timeZone: "Europe/Athens", entries: [datedTodo], nextCursor: "next" },
			),
		)
		await renderCalendar()
		click(
			[...view!.container.querySelectorAll("button")].find(
				(button) => button.textContent === "Load more occurrences",
			),
		)
		await vi.waitFor(async () => {
			await flush()
			expect(view!.container.textContent).toContain("Weekly planning")
		})
		expect(view!.container.querySelectorAll(".calendar-agenda-main")).toHaveLength(2)
		expect(list.mock.calls.some((args) => (args[0] as { cursor?: string }).cursor === "next")).toBe(true)
	})
	it("lets the user choose dates outside the default browsing window", async () => {
		await renderCalendar()
		const fill = (label: string, value: string) => {
			const field = [...view!.container.querySelectorAll("label")].find((node) =>
				node.textContent?.startsWith(label),
			)!
			const control = document.getElementById(field.htmlFor) as HTMLInputElement
			act(() => {
				Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(control, value)
				control.dispatchEvent(new Event("input", { bubbles: true }))
			})
		}
		fill("Show from", "2500-01-01")
		fill("Show through", "2500-12-31")
		click([...view!.container.querySelectorAll("button")].find((button) => button.textContent === "Show dates"))
		await vi.waitFor(() =>
			expect(list).toHaveBeenCalledWith(expect.objectContaining({ from: "2500-01-01", to: "2500-12-31" })),
		)
	})

	it("can restore a series with no visible occurrences through Manage events", async () => {
		const source = {
			...recurringEvent,
			id: 7,
			at: recurringEvent.seriesAt,
			exceptions: [{ originalStart: recurringEvent.originalStartEpochMs }],
		}
		list.mockResolvedValue({ timeZone: "Europe/Athens", entries: [], nextCursor: null })
		listEvents.mockResolvedValue({ events: [source] })
		getEvent.mockResolvedValue(source)
		await renderCalendar()
		click([...view!.container.querySelectorAll("button")].find((button) => button.textContent === "Manage events"))
		await vi.waitFor(async () => {
			await flush()
			expect(document.body.textContent).toContain("All stored events")
		})
		click([...document.querySelectorAll("button")].find((button) => button.textContent === "Weekly planning"))
		await vi.waitFor(async () => {
			await flush()
			expect(document.body.textContent).toContain("Edit series")
		})
		click(
			[...document.querySelectorAll("summary")].find(
				(node) => node.textContent === "Occurrence additions and exceptions",
			),
		)
		click(
			[...document.querySelectorAll("button")].find(
				(button) => button.textContent === "Restore original occurrence",
			),
		)
		click([...document.querySelectorAll("button")].find((button) => button.textContent === "Save series"))
		await vi.waitFor(() => expect(updateEvent).toHaveBeenCalledWith(7, expect.objectContaining({ exceptions: [] })))
	})

	it("confirms before deleting an entire recurring series", async () => {
		const confirm = vi.spyOn(window, "confirm").mockReturnValue(true)
		list.mockResolvedValue({ timeZone: "Europe/Athens", entries: [recurringEvent], truncated: false })
		await renderCalendar()
		click(view!.container.querySelector('button[aria-label="Actions for Weekly planning"]'))
		await flush()
		click(
			[...document.querySelectorAll("[role=menuitem]")].find((item) =>
				item.textContent?.includes("Delete entire series"),
			),
		)
		await flush()
		expect(confirm).toHaveBeenCalledWith("Delete the entire series?")
		expect(remove).toHaveBeenCalledWith(7)
	})
})

describe("calendar metadata editing", () => {
	it("preserves provider fields and distinguishes reminder removal from no edit", () => {
		const metadata = {
			location: "Studio",
			reminderMinutesBefore: 15,
			androidCalendar: { reminders: [{ minutes: 15 }, { minutes: 60 }] },
		}
		expect(eventMetadataPayload(metadata, "Studio", "15")).toEqual(metadata)
		expect(eventMetadataPayload(metadata, "Home", "off")).toEqual({
			location: "Home",
			androidCalendar: metadata.androidCalendar,
		})
	})
})
