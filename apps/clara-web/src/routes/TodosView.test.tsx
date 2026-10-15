// @vitest-environment jsdom
import type { TodoItem, TodoItemInput } from "@clara/shared"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import {
	inputToDueAt,
	sortOrderAfterDrop,
	todoDependencyPatchAfterDrop,
	todoDisplayOrder,
	todoMatchesSearch,
	todoOverviewRows,
	TodosView,
} from "./TodosView"
import { recurrencePayload } from "./schedule"
import { todoTagColors } from "./todo-tag-colors"

const { list, create, update, remove } = vi.hoisted(() => ({
	list: vi.fn(),
	create: vi.fn(),
	update: vi.fn(),
	remove: vi.fn(),
}))

vi.mock("@/client", () => ({
	clara: { todos: { list, create, update, remove } },
}))

function todo(id: number, title: string, sortOrder: number, patch: Partial<TodoItem> = {}): TodoItem {
	return {
		id,
		title,
		description: "",
		done: false,
		priority: "normal",
		tags: [],
		dependencyIds: [],
		dueAt: null,
		metadata: {},
		sortOrder,
		createdAt: 1,
		updatedAt: 1,
		completedAt: null,
		archivedAt: null,
		recurrence: null,
		recurrenceSeriesId: null,
		recurrenceParentId: null,
		recurrenceIndex: 0,
		...patch,
	}
}

const allTodos = [
	todo(2, "Blocked first", 0, { dependencyIds: [1] }),
	todo(1, "Prerequisite", 1),
	todo(3, "Independent", 2, {
		description: "Private detail",
		priority: "urgent",
		tags: ["studio", "secondary"],
		dueAt: { year: 2099, month: 8, day: 27 },
	}),
	todo(4, "Finished", 3, { done: true, completedAt: 2 }),
	todo(5, "Stored away", 4, { archivedAt: 3 }),
]

async function flush() {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 30))
	})
}

function click(element: Element | null | undefined) {
	void act(() => element?.dispatchEvent(new MouseEvent("click", { bubbles: true })))
}

function setInput(input: HTMLInputElement | null, value: string) {
	if (!input) throw new Error(`Missing input for value ${value}`)
	// eslint-disable-next-line @typescript-eslint/unbound-method -- native value setter is applied immediately
	const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set
	act(() => {
		nativeSetter?.call(input, value)
		input.dispatchEvent(new Event("input", { bubbles: true }))
	})
}

function option(container: ParentNode, label: string): Element | undefined {
	return [...container.querySelectorAll("label")].find((node) => node.textContent?.includes(label))
}

describe("todo behavior", () => {
	it("groups ready work before blocked work and separates completed and archived items", () => {
		const byId = new Map(allTodos.map((item) => [item.id, item]))
		expect(todoDisplayOrder(allTodos, byId, "open").map((item) => item.id)).toEqual([1, 3, 2])
		expect(todoOverviewRows(allTodos, byId, "open").map((row) => row.todo.id)).toEqual([1, 2, 3])
		expect(todoDisplayOrder(allTodos, byId, "completed").map((item) => item.id)).toEqual([4])
		expect(todoDisplayOrder(allTodos, byId, "archived").map((item) => item.id)).toEqual([5])
	})

	it("shows one active blocking chain and falls through to the remaining blocker", () => {
		const d = todo(4, "D", 0)
		const b = todo(2, "B", 1, { dependencyIds: [4] })
		const a = todo(1, "A", 2, { dependencyIds: [2, 3] })
		const c = todo(3, "C", 3)
		const all = [a, b, c, d]
		const byId = new Map(all.map((item) => [item.id, item]))
		const rows = todoOverviewRows(all, byId, "open")

		expect(rows.map((row) => row.todo.id)).toEqual([4, 2, 1, 3])
		expect(
			rows.map((row) => [row.todo.id, row.activeParentId, row.graph.depth, row.graph.hiddenBlockerCount]),
		).toEqual([
			[4, null, 0, 0],
			[2, 4, 1, 0],
			[1, 2, 2, 1],
			[3, null, 0, 0],
		])

		const bDone = all.map((item) => (item.id === 2 || item.id === 4 ? { ...item, done: true } : item))
		const fallthroughById = new Map(bDone.map((item) => [item.id, item]))
		const fallthrough = todoOverviewRows(bDone, fallthroughById, "open")

		expect(fallthrough.map((row) => row.todo.id)).toEqual([3, 1])
		expect(fallthrough.map((row) => [row.todo.id, row.activeParentId, row.graph.depth])).toEqual([
			[3, null, 0],
			[1, 3, 1],
		])
	})

	it("searches details tags and structured due values without changing the Core data", () => {
		expect(todoMatchesSearch(allTodos[2], "private")).toBe(true)
		expect(todoMatchesSearch(allTodos[2], "studio")).toBe(true)
		expect(todoMatchesSearch(allTodos[2], "2099-08-27")).toBe(true)
		expect(todoMatchesSearch(allTodos[2], "missing")).toBe(false)
	})

	it("calculates a durable fractional order inside the moved item's availability group", () => {
		const byId = new Map(allTodos.map((item) => [item.id, item]))
		const reordered = [allTodos[2], allTodos[1], allTodos[0]]
		expect(sortOrderAfterDrop(reordered, 1, byId)).toBe(2 + 1024)
		expect(sortOrderAfterDrop(reordered, 2, byId)).toBe(0)
	})

	it("adds the row above as a dependency when a dropped todo is dragged right", () => {
		const parent = todo(1, "Parent", 0)
		const moved = todo(2, "Moved", 1024)
		const sibling = todo(3, "Sibling", 2048, { dependencyIds: [1] })
		const byId = new Map([parent, moved, sibling].map((item) => [item.id, item]))
		const activeParentById = new Map<number, number | null>([
			[1, null],
			[2, null],
			[3, 1],
		])

		expect(todoDependencyPatchAfterDrop([parent, moved, sibling], 2, byId, activeParentById, 48)).toEqual({
			sortOrder: 1024,
			dependencyIds: [1],
		})
		expect(todoDependencyPatchAfterDrop([parent, moved], 2, byId, activeParentById, 8)).toBeNull()
	})

	it("rejects drag nesting that would create a dependency cycle", () => {
		const moved = todo(1, "Moved", 0)
		const parent = todo(2, "Parent", 1024, { dependencyIds: [1] })
		const byId = new Map([moved, parent].map((item) => [item.id, item]))
		const activeParentById = new Map<number, number | null>([
			[1, null],
			[2, 1],
		])

		expect(todoDependencyPatchAfterDrop([parent, moved], 1, byId, activeParentById, 48)).toEqual({
			error: "Parent already depends on this todo",
		})
	})

	it("keeps date-only and timed due values distinct and records an IANA zone for timed values", () => {
		expect(inputToDueAt("2099-08-27", "")).toEqual({ year: 2099, month: 8, day: 27 })
		expect(inputToDueAt("2099-08-27", "14:05", "Europe/Athens")).toEqual({
			year: 2099,
			month: 8,
			day: 27,
			hour: 14,
			minute: 5,
			timeZone: "Europe/Athens",
		})
	})

	it("preserves advanced recurrence fields unless the user explicitly removes recurrence", () => {
		const advanced = {
			"@type": "RecurrenceRule",
			frequency: "weekly",
			byDay: [{ "@type": "NDay", day: "mo" }],
			interval: 2,
		}
		expect(recurrencePayload("weekly", 3, 8, advanced)).toEqual({ ...advanced, interval: 3, count: 8 })
		expect(recurrencePayload("weekly", 1, null, advanced, "2099-08-27T17:00")).toEqual({
			"@type": "RecurrenceRule",
			frequency: "weekly",
			byDay: advanced.byDay,
			until: "2099-08-27T17:00",
		})
		expect(recurrencePayload("custom", 1, null, advanced)).toBe(advanced)
		expect(recurrencePayload("none", 1, null, advanced)).toBeNull()
	})
})

describe("TodosView", () => {
	let view: RenderResult | null = null

	beforeEach(() => {
		list.mockImplementation(({ archived, displayQuery }: { archived?: boolean; displayQuery?: string }) =>
			Promise.resolve({
				todos: allTodos.filter(
					(item) =>
						(item.archivedAt !== null) === (archived === true) &&
						(!displayQuery || todoMatchesSearch(item, displayQuery)),
				),
				nextCursor: null,
			}),
		)
		create.mockResolvedValue(todo(10, "New item", 10))
		update.mockImplementation((id: number) =>
			Promise.resolve(allTodos.find((item) => item.id === id) ?? allTodos[0]),
		)
		remove.mockResolvedValue({ ok: true })
	})

	afterEach(() => {
		view?.unmount()
		view = null
		vi.restoreAllMocks()
		vi.clearAllMocks()
	})

	async function renderTodos() {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
		view = await renderUi(
			<QueryClientProvider client={client}>
				<TodosView />
			</QueryClientProvider>,
		)
		await flush()
	}

	it("loads active data without the archive and renders only the quiet four-control row", async () => {
		await renderTodos()
		expect(list).toHaveBeenCalledExactlyOnceWith({ archived: false, cursor: undefined, limit: 500, related: true })
		const rows = [...view!.container.querySelectorAll<HTMLElement>(".todo-row")]
		expect(rows.map((row) => row.querySelector(".todo-title > span")?.textContent)).toEqual([
			"Prerequisite",
			"Blocked first",
			"Independent",
		])
		expect(rows[2].textContent).not.toContain("Private detail")
		expect(rows[2].textContent).not.toContain("urgent")
		const flavor = document.documentElement.dataset.mantineColorScheme === "dark" ? "mocha" : "latte"
		const expectedTagColors = todoTagColors("studio", flavor)!
		const colorProbe = document.createElement("div")
		colorProbe.style.backgroundColor = expectedTagColors.container
		colorProbe.style.color = expectedTagColors.content
		expect(rows[2].style.backgroundColor).toBe(colorProbe.style.backgroundColor)
		expect(rows[2].style.color).toBe(colorProbe.style.color)
		expect(rows[0].style.backgroundColor).toBe("")
		expect(rows[2].querySelectorAll("button, input")).toHaveLength(4)
		expect(rows[1].querySelector('input[type="checkbox"]')).toHaveProperty("disabled", true)
		expect(rows[1].querySelector('input[type="checkbox"]')?.getAttribute("aria-label")).toBe(
			"Complete Blocked first. Blocked until Prerequisite",
		)
		expect(rows.map((row) => row.style.getPropertyValue("--todo-depth"))).toEqual(["0", "1", "0"])
		expect(view!.container.querySelector('[class*="todo-graph"]')).toBeNull()
	})

	it("loads the archive on demand and searches active tasks locally", async () => {
		await renderTodos()
		click(option(view!.container, "Completed"))
		expect(view!.container.querySelector(".todo-title")?.textContent).toContain("Finished")

		click(option(view!.container, "Archived"))
		await flush()
		expect(view!.container.querySelector(".todo-title")?.textContent).toContain("Stored away")

		click(option(view!.container, "Open"))
		setInput(view!.container.querySelector('input[aria-label="Search todos"]'), "studio")
		expect(view!.container.querySelectorAll(".todo-row")).toHaveLength(1)
		expect(view!.container.querySelector(".todo-title")?.textContent).toContain("Independent")
		expect(list).toHaveBeenCalledTimes(2)
	})

	it("creates a timed todo with the browser timezone and preserved Core metadata semantics", async () => {
		await renderTodos()
		click([...view!.container.querySelectorAll("button")].find((button) => button.textContent?.trim() === "New"))
		await flush()
		const title = document.querySelector<HTMLInputElement>("input[required]")
		setInput(title, "Call the garage")
		setInput(document.querySelector<HTMLInputElement>('input[type="date"]'), "2099-08-27")
		setInput(document.querySelector<HTMLInputElement>('input[type="time"]'), "14:05")
		click([...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Save"))
		await flush()

		expect(create).toHaveBeenCalledOnce()
		const created = create.mock.calls[0][0] as TodoItemInput
		expect(created).toMatchObject({
			title: "Call the garage",
			dueAt: { year: 2099, month: 8, day: 27, hour: 14, minute: 5 },
			recurrence: null,
			metadata: {},
		})
		expect(created.dueAt?.timeZone).toBeTruthy()
	})

	it("follows active pages and fetches archive continuation only when requested", async () => {
		list.mockImplementation(({ archived, cursor }: { archived: boolean; cursor?: string }) =>
			Promise.resolve({
				todos: archived
					? [
							todo(cursor ? 7 : 6, cursor ? "Older archive" : "Recent archive", cursor ? 7 : 6, {
								archivedAt: 3,
							}),
						]
					: cursor
						? [allTodos[2]]
						: [allTodos[1]],
				nextCursor: cursor ? null : "next-page",
			}),
		)
		await renderTodos()
		expect(view!.container.querySelectorAll(".todo-row")).toHaveLength(2)
		expect(list).toHaveBeenCalledTimes(2)
		click(option(view!.container, "Archived"))
		await flush()
		expect(view!.container.querySelectorAll(".todo-row")).toHaveLength(1)
		expect(list).toHaveBeenCalledTimes(3)
		click(
			[...view!.container.querySelectorAll("button")].find((button) =>
				button.textContent?.includes("Load more archived"),
			),
		)
		await flush()
		expect(view!.container.querySelectorAll(".todo-row")).toHaveLength(2)
		expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ archived: true, cursor: "next-page" }))
	})

	it("restores archived todos through the same Core update operation", async () => {
		await renderTodos()
		click(option(view!.container, "Archived"))
		await flush()
		click(view!.container.querySelector('button[aria-label="Edit Stored away"]'))
		await flush()
		click([...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Restore"))
		await flush()
		expect(update).toHaveBeenCalledWith(5, { archived: false })
	})

	it("confirms destructive deletion before removing a todo from Core", async () => {
		const confirm = vi.spyOn(window, "confirm").mockReturnValue(true)
		await renderTodos()
		click(view!.container.querySelector('button[aria-label="Delete Independent"]'))
		await flush()
		expect(confirm).toHaveBeenCalledOnce()
		expect(remove).toHaveBeenCalledWith(3)
	})
})
