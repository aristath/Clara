// @vitest-environment jsdom
import type { CalendarEntry } from "@clara/shared"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { CalendarView } from "./CalendarView"

const { list, update } = vi.hoisted(() => ({ list: vi.fn(), update: vi.fn() }))

vi.mock("@/client", () => ({
	clara: {
		calendar: { list },
		todos: { update },
		events: { create: vi.fn(), update: vi.fn(), remove: vi.fn() },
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

async function flush() {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 30))
	})
}

describe("CalendarView", () => {
	let view: RenderResult | null = null

	beforeEach(() => {
		list.mockResolvedValue({ entries: [datedTodo] })
		update.mockResolvedValue({})
	})

	afterEach(() => {
		view?.unmount()
		view = null
		vi.clearAllMocks()
	})

	it("shows dated todos as distinct calendar items and completes them as todos", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
		view = await renderUi(
			<QueryClientProvider client={client}>
				<CalendarView />
			</QueryClientProvider>,
		)
		await flush()

		expect(view.container.textContent).toContain("Renew passport")
		expect(view.container.textContent).toContain("to do")
		expect(view.container.textContent).toContain("high")

		act(() => {
			view?.container
				.querySelector('button[aria-label="Complete Renew passport"]')
				?.dispatchEvent(new MouseEvent("click", { bubbles: true }))
		})
		await flush()
		expect(update).toHaveBeenCalledWith(12, { done: true })
	})

	it("disables completion for blocked todos", async () => {
		list.mockResolvedValue({ entries: [{ ...datedTodo, blocked: true }] })
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
		view = await renderUi(
			<QueryClientProvider client={client}>
				<CalendarView />
			</QueryClientProvider>,
		)
		await flush()

		const complete = view.container.querySelector('button[aria-label="Complete Renew passport"]')
		expect(complete).toHaveProperty("disabled", true)
		expect(view.container.textContent).toContain("blocked")
	})
})
