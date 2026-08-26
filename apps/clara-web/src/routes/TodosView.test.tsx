// @vitest-environment jsdom
import type { TodoItem } from "@clara/shared"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { act } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { TodosView } from "./TodosView"

const { list } = vi.hoisted(() => ({ list: vi.fn() }))

vi.mock("@/client", () => ({
	clara: {
		todos: { list, create: vi.fn(), update: vi.fn(), remove: vi.fn() },
	},
}))

function todo(id: number, title: string, sortOrder: number, dependencyIds: number[] = []): TodoItem {
	return {
		id,
		title,
		description: "",
		done: false,
		priority: "normal",
		tags: [],
		dependencyIds,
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
	}
}

async function flush() {
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 30))
	})
}

describe("TodosView", () => {
	let view: RenderResult | null = null

	beforeEach(() => {
		list.mockResolvedValue({
			todos: [todo(2, "Blocked first", 0, [1]), todo(1, "Prerequisite", 1), todo(3, "Independent", 2)],
		})
	})

	afterEach(() => {
		view?.unmount()
		view = null
		vi.clearAllMocks()
	})

	it("puts actionable todos first and disables blocked completion", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
		view = await renderUi(
			<QueryClientProvider client={client}>
				<TodosView />
			</QueryClientProvider>,
		)
		await flush()

		const nodes = [...view.container.querySelectorAll<HTMLElement>(".todo-node")]
		expect(nodes.map((node) => node.querySelector(".todo-node-title")?.textContent)).toEqual([
			"Prerequisite",
			"Independent",
			"Blocked firstblocked",
		])
		expect(nodes[2].querySelector('input[type="checkbox"]')).toHaveProperty("disabled", true)
	})
})
