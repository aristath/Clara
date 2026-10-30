import { join } from "node:path"
import { CLARA_DIR } from "../core/paths"
import { requestAutomationScheduleRefresh } from "../automations/reschedule-signal"
import { notifyWakeListeners } from "../automations/event-outbox"
import { TodoOutbox } from "./outbox"
import { todoQuery, todoQueryAsync } from "./engine"
import type { TodoItem, TodoItemInput, TodoItemPatch, TodoMutationContext, TodoQuery } from "./types"
export * from "./types"

// JSON turns NaN/Infinity into null, which these fields accept as an omitted value.
function nonFinite(value: number | null | undefined): boolean {
	return typeof value === "number" && !Number.isFinite(value)
}

export function filterItemsByQuery(items: TodoItem[], query: string): TodoItem[] {
	if (items.length === 0) return []
	const matches = todoQuery<boolean[]>({ op: "matchesMany", items, query })
	return items.filter((_, index) => matches[index])
}
export interface TodoPage {
	items: TodoItem[]
	nextCursor: string | null
	warnings: string[]
}
export interface TodoHandle {
	readonly outbox: TodoOutbox
	createItem(input: TodoItemInput, context?: TodoMutationContext): Promise<TodoItem>
	updateItem(id: number, patch: TodoItemPatch, context?: TodoMutationContext): Promise<TodoItem | null>
	deleteItem(id: number, context?: TodoMutationContext): boolean
	getItem(id: number): TodoItem | null
	getSuccessor(id: number): TodoItem | null
	queryItems(input?: TodoQuery): TodoItem[]
	queryItemsResult(input?: TodoQuery): { items: TodoItem[]; warnings: string[] }
	queryPage(input?: TodoQuery & { limit?: number; cursor?: string }): TodoPage
}
export function createTodoStore(root = join(CLARA_DIR, "shared", "todos")): TodoHandle {
	const query = <T>(request: Record<string, unknown>) => todoQuery<T>({ directory: root, ...request })
	function changed<T>(result: T): T {
		if (result) {
			requestAutomationScheduleRefresh()
			queueMicrotask(notifyWakeListeners)
		}
		return result
	}

	return {
		outbox: new TodoOutbox(root),
		async createItem(input, context) {
			if (nonFinite(input.sortOrder)) throw new Error("sortOrder must be finite")
			return changed(await todoQueryAsync<TodoItem>({ directory: root, op: "create", input, context }))
		},
		async updateItem(id, patch, context) {
			if (nonFinite(patch.sortOrder)) {
				// The predecessor resolves a missing target before validating its patch.
				if (!query<TodoItem | null>({ op: "get", id })) return null
				throw new Error("sortOrder must be finite")
			}
			// JSON omits undefined object properties, but an explicitly supplied
			// undefined patch field has the predecessor's reset semantics.
			const supplied = Object.fromEntries(Object.entries(patch).map(([key, value]) => [key, value ?? null]))
			return changed(
				await todoQueryAsync<TodoItem | null>({ directory: root, op: "update", id, patch: supplied, context }),
			)
		},
		deleteItem: (id, context) => changed(query<boolean>({ op: "delete", id, context })),
		getItem: (id) => query({ op: "get", id }),
		getSuccessor: (id) => query({ op: "successor", id }),
		queryItems: (options = {}) => query({ op: "query", options }),
		queryItemsResult: (options = {}) => query({ op: "queryResult", options }),
		queryPage(options = {}) {
			if (nonFinite(options.limit)) throw new Error("limit must be between 1 and 500")
			return query({ op: "page", options })
		},
	}
}
let todoHandle: TodoHandle | null = null
export function getTodoHandle(): TodoHandle {
	return (todoHandle ??= createTodoStore())
}
export function __setTodoHandleForTests(handle: TodoHandle | null): void {
	todoHandle = handle
}
