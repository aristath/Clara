// @vitest-environment jsdom
import type { CalendarEntry, CalendarEventInput } from "@clara/shared"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { CalendarView, eventMetadataPayload } from "./CalendarView"

const { list, create, updateEvent, remove, updateTodo } = vi.hoisted(() => ({
	list: vi.fn(),
	create: vi.fn(),
	updateEvent: vi.fn(),
	remove: vi.fn(),
	updateTodo: vi.fn(),
}))

vi.mock("@/client", () => ({
	clara: {
		calendar: { list },
		todos: { update: updateTodo },
		events: { create, update: updateEvent, remove },
	},
}))

const datedTodo: CalendarEntry = {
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
		list.mockResolvedValue({ entries: [datedTodo], truncated: false })
		updateTodo.mockResolvedValue({})
		updateEvent.mockResolvedValue({})
		create.mockResolvedValue({})
		remove.mockResolvedValue({ ok: true })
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

	it("shows dated todos without treating their priority as calendar meaning", async () => {
		await renderCalendar()
		expect(view!.container.textContent).toContain("Renew passport")
		expect(view!.container.textContent).toContain("Todo")
		expect(view!.container.textContent).not.toContain("high")
		const range = list.mock.calls[0][0] as { from: number; to: number }
		expect(range.to).toBeGreaterThan(range.from)
		expect(range.to - range.from).toBeGreaterThan(2 * 365 * 24 * 60 * 60 * 1000)

		click(view!.container.querySelector('button[aria-label="Complete Renew passport"]'))
		await flush()
		expect(updateTodo).toHaveBeenCalledWith(12, { done: true })
	})

	it("disables completion for blocked todos", async () => {
		list.mockResolvedValue({ entries: [{ ...datedTodo, blocked: true }], truncated: false })
		await renderCalendar()
		const complete = view!.container.querySelector('button[aria-label="Complete Renew passport"]')
		expect(complete).toHaveProperty("disabled", true)
		expect(view!.container.textContent).toContain("Blocked")
	})

	it("edits a projected occurrence through its original series anchor without flattening metadata", async () => {
		list.mockResolvedValue({ entries: [recurringEvent], truncated: false })
		await renderCalendar()
		click(view!.container.querySelector(".calendar-agenda-main"))
		await flush()
		expect(document.body.textContent).toContain("Edit series")
		const start = document.querySelector<HTMLInputElement>('input[type="datetime-local"]')
		expect(start?.value).toBe("2099-08-01T10:00")

		click([...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Save"))
		await flush()
		expect(updateEvent).toHaveBeenCalledOnce()
		const [id, input] = updateEvent.mock.calls[0] as [number, CalendarEventInput]
		expect(id).toBe(7)
		expect(input.at).toMatchObject({ year: 2099, month: 8, day: 1, hour: 10 })
		expect(input.metadata).toEqual(recurringEvent.metadata)
		expect(input.recurrence).toEqual(recurringEvent.recurrence)
	})

	it("confirms before deleting an entire recurring series", async () => {
		const confirm = vi.spyOn(window, "confirm").mockReturnValue(true)
		list.mockResolvedValue({ entries: [recurringEvent], truncated: false })
		await renderCalendar()
		click(view!.container.querySelector('button[aria-label="Delete Weekly planning"]'))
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
			calendarRemindersDisabled: true,
		})
	})
})
