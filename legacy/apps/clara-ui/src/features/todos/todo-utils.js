import { todoMatchesDisplaySearch } from "../../browser/index.js"
import { timeInputParts, timeInputValue } from "../calendar/date-input.js"
const SORT_ORDER_STEP = 1024
export const TODO_NEST_THRESHOLD_PX = 32
function pad(value) {
	return String(value).padStart(2, "0")
}
export function dueAtToDateInput(due) {
	return due ? `${due.year}-${pad(due.month)}-${pad(due.day)}` : ""
}
export function dueAtToTimeInput(due) {
	if (!due || (due.hour === undefined && due.minute === undefined)) return ""
	return timeInputValue(due)
}
export function inputToDueAt(dateValue, timeValue) {
	const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateValue)
	if (!date) return null
	const due = { year: +date[1], month: +date[2], day: +date[3] }
	if (!timeValue) return due
	const time = timeInputParts(timeValue)
	if (!time) return null
	return {
		...due,
		...time,
	}
}
export function parseTags(value) {
	const tags = []
	for (const part of value.split(",")) {
		const trimmed = part.trim()
		if (trimmed && !tags.includes(trimmed)) tags.push(trimmed)
	}
	return tags
}
export function dependencyTitle(todoById, id) {
	return todoById.get(id)?.title ?? `#${id}`
}
export function dependencyGraph(todos) {
	return new Map(todos.map((todo) => [todo.id, todo.dependencyIds]))
}
export function reachesDependency(graph, fromId, targetId) {
	const seen = new Set()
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
export function todoIsBlocked(todo, todoById) {
	return !todo.done && todo.dependencyIds.some((id) => !todoById.get(id)?.done)
}
export const todoMatchesSearch = todoMatchesDisplaySearch
export function todoDisplayOrder(todos, todoById, section = "open", query = "") {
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
export function sortOrderAfterDrop(items, movedId, todoById) {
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
function dependencyIdsWithParent(todo, parentId) {
	return todo.dependencyIds.includes(parentId) ? todo.dependencyIds : [...todo.dependencyIds, parentId]
}
function sortOrderWithinParent(items, movedId, parentId, activeParentByTodoId) {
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
export function todoDependencyPatchAfterDrop(items, movedId, todoById, activeParentByTodoId, horizontalDelta) {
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
	const patch = { sortOrder }
	if (dependencyIds.length !== moved.dependencyIds.length) patch.dependencyIds = dependencyIds
	return patch.dependencyIds || patch.sortOrder !== moved.sortOrder ? patch : null
}
function incompleteDependencyIds(todo, todoById) {
	return todo.dependencyIds.filter((id) => !todoById.get(id)?.done)
}
function activeDependencyParent(todo, todoById, candidateIds, baseIndex, depthMemo = new Map()) {
	const candidates = incompleteDependencyIds(todo, todoById).filter((id) => candidateIds.has(id))
	if (!candidates.length) return null
	return candidates
		.map((id) => ({ id, depth: activeDependencyDepth(id, todoById, candidateIds, baseIndex, depthMemo) }))
		.sort((a, b) => b.depth - a.depth || (baseIndex.get(a.id) ?? 0) - (baseIndex.get(b.id) ?? 0) || a.id - b.id)[0]
		.id
}
function activeDependencyDepth(id, todoById, candidateIds, baseIndex, depthMemo) {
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
export function todoOverviewRows(todos, todoById, section = "open", query = "") {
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
	const parentById = new Map()
	const depthMemo = new Map()
	for (const todo of base) {
		parentById.set(todo.id, activeDependencyParent(todo, todoById, candidateIds, baseIndex, depthMemo))
	}
	const childrenByParent = new Map()
	for (const todo of base) {
		const parentId = parentById.get(todo.id)
		if (parentId === null || parentId === undefined) continue
		childrenByParent.set(parentId, [...(childrenByParent.get(parentId) ?? []), todo])
	}
	for (const children of childrenByParent.values()) {
		children.sort((a, b) => (baseIndex.get(a.id) ?? 0) - (baseIndex.get(b.id) ?? 0) || a.id - b.id)
	}
	const rows = []
	const emitted = new Set()
	function append(todo, depth) {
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
