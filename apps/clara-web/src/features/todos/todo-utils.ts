import type { EventDateParts, TodoItem } from "@clara/shared"
import { todoMatchesDisplaySearch } from "@clara/shared"
import { timeInputParts, timeInputValue } from "../calendar/date-input"

const SORT_ORDER_STEP = 1024
export const TODO_NEST_THRESHOLD_PX = 32

export type TodoSection = "open" | "completed" | "archived"

function pad(value: number): string {
	return String(value).padStart(2, "0")
}

export function dueAtToDateInput(due: EventDateParts | null): string {
	return due ? `${due.year}-${pad(due.month)}-${pad(due.day)}` : ""
}

export function dueAtToTimeInput(due: EventDateParts | null): string {
	if (!due || (due.hour === undefined && due.minute === undefined)) return ""
	return timeInputValue(due)
}

export function inputToDueAt(dateValue: string, timeValue: string): EventDateParts | null {
	const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateValue)
	if (!date) return null
	const due: EventDateParts = { year: +date[1], month: +date[2], day: +date[3] }
	if (!timeValue) return due
	const time = timeInputParts(timeValue)
	if (!time) return null
	return {
		...due,
		...time,
	}
}

export function parseTags(value: string): string[] {
	const tags: string[] = []
	for (const part of value.split(",")) {
		const trimmed = part.trim()
		if (trimmed && !tags.includes(trimmed)) tags.push(trimmed)
	}
	return tags
}

export function dependencyTitle(todoById: Map<number, TodoItem>, id: number): string {
	return todoById.get(id)?.title ?? `#${id}`
}

export function dependencyGraph(todos: TodoItem[]): Map<number, number[]> {
	return new Map(todos.map((todo) => [todo.id, todo.dependencyIds]))
}

export function reachesDependency(graph: Map<number, number[]>, fromId: number, targetId: number): boolean {
	const seen = new Set<number>()
	const stack = [...(graph.get(fromId) ?? [])]
	while (stack.length) {
		const next = stack.pop()
		if (next === undefined) continue
		if (next === targetId) return true
		if (seen.has(next)) continue
		seen.add(next)
		stack.push(...(graph.get(next) ?? []))
	}
	return false
}

export function todoIsBlocked(todo: TodoItem, todoById: Map<number, TodoItem>): boolean {
	return !todo.done && todo.dependencyIds.some((id) => !todoById.get(id)?.done)
}

export const todoMatchesSearch = todoMatchesDisplaySearch

export function todoDisplayOrder(
	todos: TodoItem[],
	todoById: Map<number, TodoItem>,
	section: TodoSection = "open",
	query = "",
): TodoItem[] {
	return todos
		.filter((todo) => {
			if (section === "archived") return todo.archivedAt !== null
			if (todo.archivedAt !== null) return false
			return section === "completed" ? todo.done : !todo.done
		})
		.filter((todo) => todoMatchesSearch(todo, query))
		.sort(
			(a, b) =>
				(section === "open" ? Number(todoIsBlocked(a, todoById)) - Number(todoIsBlocked(b, todoById)) : 0) ||
				a.sortOrder - b.sortOrder ||
				a.id - b.id,
		)
}

export function sortOrderAfterDrop(items: TodoItem[], movedId: number, todoById: Map<number, TodoItem>): number | null {
	const moved = items.find((todo) => todo.id === movedId)
	if (!moved) return null
	const blocked = todoIsBlocked(moved, todoById)
	const group = items.filter((todo) => todoIsBlocked(todo, todoById) === blocked)
	const index = group.findIndex((todo) => todo.id === movedId)
	if (index < 0) return null
	const previous = group[index - 1]?.sortOrder
	const next = group[index + 1]?.sortOrder
	if (previous === undefined && next === undefined) return moved.sortOrder
	if (previous === undefined) return next - SORT_ORDER_STEP
	if (next === undefined) return previous + SORT_ORDER_STEP
	return previous + (next - previous) / 2
}

export interface TodoDropPatch {
	sortOrder: number
	dependencyIds?: number[]
}
export type TodoDropIntent = TodoDropPatch | { error: string }

function dependencyIdsWithParent(todo: TodoItem, parentId: number): number[] {
	return todo.dependencyIds.includes(parentId) ? todo.dependencyIds : [...todo.dependencyIds, parentId]
}

function sortOrderWithinParent(
	items: TodoItem[],
	movedId: number,
	parentId: number,
	activeParentByTodoId: Map<number, number | null>,
): number | null {
	const moved = items.find((todo) => todo.id === movedId)
	if (!moved) return null
	const siblings = items.filter(
		(todo) => (todo.id === movedId ? parentId : (activeParentByTodoId.get(todo.id) ?? null)) === parentId,
	)
	const index = siblings.findIndex((todo) => todo.id === movedId)
	if (index < 0) return null
	const previous = siblings[index - 1]?.sortOrder
	const next = siblings[index + 1]?.sortOrder
	if (previous === undefined && next === undefined) return moved.sortOrder
	if (previous === undefined) return next - SORT_ORDER_STEP
	if (next === undefined) return previous + SORT_ORDER_STEP
	return previous + (next - previous) / 2
}

export function todoDependencyPatchAfterDrop(
	items: TodoItem[],
	movedId: number,
	todoById: Map<number, TodoItem>,
	activeParentByTodoId: Map<number, number | null>,
	horizontalDelta: number,
): TodoDropIntent | null {
	if (horizontalDelta < TODO_NEST_THRESHOLD_PX) return null
	const movedIndex = items.findIndex((todo) => todo.id === movedId)
	const moved = todoById.get(movedId)
	const parent = movedIndex > 0 ? items[movedIndex - 1] : null
	if (!moved || !parent) return { error: "Drop a task below another task before nesting it" }
	if (parent.id === moved.id) return null
	if (reachesDependency(dependencyGraph([...todoById.values()]), parent.id, moved.id)) {
		return { error: `${parent.title} already depends on this todo` }
	}
	const dependencyIds = dependencyIdsWithParent(moved, parent.id)
	const sortOrder = sortOrderWithinParent(items, moved.id, parent.id, activeParentByTodoId)
	if (sortOrder === null) return null
	const patch: TodoDropPatch = { sortOrder }
	if (dependencyIds.length !== moved.dependencyIds.length) patch.dependencyIds = dependencyIds
	return patch.dependencyIds || patch.sortOrder !== moved.sortOrder ? patch : null
}

export interface TodoOverviewGraph {
	depth: number
	hasParent: boolean
	hasChildren: boolean
	hiddenBlockerCount: number
}

export interface TodoOverviewRow {
	todo: TodoItem
	activeParentId: number | null
	graph: TodoOverviewGraph
}

function incompleteDependencyIds(todo: TodoItem, todoById: Map<number, TodoItem>): number[] {
	return todo.dependencyIds.filter((id) => !todoById.get(id)?.done)
}

function activeDependencyParent(
	todo: TodoItem,
	todoById: Map<number, TodoItem>,
	candidateIds: Set<number>,
	baseIndex: Map<number, number>,
	depthMemo = new Map<number, number>(),
): number | null {
	const candidates = incompleteDependencyIds(todo, todoById).filter((id) => candidateIds.has(id))
	if (!candidates.length) return null
	return candidates
		.map((id) => ({ id, depth: activeDependencyDepth(id, todoById, candidateIds, baseIndex, depthMemo) }))
		.sort((a, b) => b.depth - a.depth || (baseIndex.get(a.id) ?? 0) - (baseIndex.get(b.id) ?? 0) || a.id - b.id)[0]
		.id
}

function activeDependencyDepth(
	id: number,
	todoById: Map<number, TodoItem>,
	candidateIds: Set<number>,
	baseIndex: Map<number, number>,
	depthMemo: Map<number, number>,
): number {
	const cached = depthMemo.get(id)
	if (cached !== undefined) return cached
	const todo = todoById.get(id)
	if (!todo) return 0
	depthMemo.set(id, 0)
	const parent = activeDependencyParent(todo, todoById, candidateIds, baseIndex, depthMemo)
	const depth = parent === null ? 0 : 1 + activeDependencyDepth(parent, todoById, candidateIds, baseIndex, depthMemo)
	depthMemo.set(id, depth)
	return depth
}

export function todoOverviewRows(
	todos: TodoItem[],
	todoById: Map<number, TodoItem>,
	section: TodoSection = "open",
	query = "",
): TodoOverviewRow[] {
	const base = todoDisplayOrder(todos, todoById, section, query)
	if (section !== "open") {
		return base.map((todo) => ({
			todo,
			activeParentId: null,
			graph: { depth: 0, hasParent: false, hasChildren: false, hiddenBlockerCount: 0 },
		}))
	}
	const candidateIds = new Set(base.map((todo) => todo.id))
	const baseIndex = new Map(base.map((todo, index) => [todo.id, index]))
	const parentById = new Map<number, number | null>()
	const depthMemo = new Map<number, number>()
	for (const todo of base) {
		parentById.set(todo.id, activeDependencyParent(todo, todoById, candidateIds, baseIndex, depthMemo))
	}
	const childrenByParent = new Map<number, TodoItem[]>()
	for (const todo of base) {
		const parentId = parentById.get(todo.id)
		if (parentId === null || parentId === undefined) continue
		childrenByParent.set(parentId, [...(childrenByParent.get(parentId) ?? []), todo])
	}
	for (const children of childrenByParent.values()) {
		children.sort((a, b) => (baseIndex.get(a.id) ?? 0) - (baseIndex.get(b.id) ?? 0) || a.id - b.id)
	}
	const rows: TodoOverviewRow[] = []
	const emitted = new Set<number>()
	function append(todo: TodoItem, depth: number) {
		if (emitted.has(todo.id)) return
		emitted.add(todo.id)
		const activeParentId = parentById.get(todo.id) ?? null
		const childRows = childrenByParent.get(todo.id) ?? []
		const hiddenBlockerCount = Math.max(
			0,
			incompleteDependencyIds(todo, todoById).length - (activeParentId === null ? 0 : 1),
		)
		rows.push({
			todo,
			activeParentId,
			graph: {
				depth,
				hasParent: activeParentId !== null,
				hasChildren: childRows.length > 0,
				hiddenBlockerCount,
			},
		})
		for (const child of childRows) append(child, depth + 1)
	}
	for (const todo of base) {
		if (parentById.get(todo.id) === null) append(todo, 0)
	}
	for (const todo of base) append(todo, 0)
	return rows
}
