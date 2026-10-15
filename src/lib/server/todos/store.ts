import { todoMatchesDisplaySearch } from "@clara/shared"
import { randomUUID } from "node:crypto"
import { join } from "node:path"
import { CLARA_DIR } from "../core/paths"
import { publishSyncAvailable } from "../sync/change-signal"
import { requestAutomationScheduleRefresh } from "../automations/reschedule-signal"
import { notifyWakeListeners } from "../automations/event-outbox"
import { nextRecurrenceDateParts, normalizeRecurrenceRule, type RecurrenceRule } from "../events/store"
import { TodoFileStore } from "./file-store"
import { TodoOutbox, newTodoEvent } from "./outbox"
import { type TodoRecord } from "./records"
import type { TodoOutboxRecord } from "./outbox-records"
import {
	itemMatchesQuery,
	normalizePriority,
	normalizeTags,
	normalizeDependencyIds,
	normalizeDueAt,
	requiredText,
	requiredId,
} from "./validation"
import type {
	TodoItem,
	TodoItemInput,
	TodoItemPatch,
	TodoMutationContext,
	TodoQuery,
	TodoDateParts,
	TodoPriority,
	JsonObject,
} from "./types"
export * from "./types"
export { itemMatchesQuery } from "./validation"

export interface TodoPage {
	items: TodoItem[]
	nextCursor: string | null
	warnings: string[]
}
export interface TodoHandle {
	readonly files: TodoFileStore
	readonly outbox: TodoOutbox
	close(): void
	createItem(input: TodoItemInput, context?: TodoMutationContext): TodoItem
	updateItem(id: number, patch: TodoItemPatch, context?: TodoMutationContext): TodoItem | null
	deleteItem(id: number, context?: TodoMutationContext): boolean
	getItem(id: number): TodoItem | null
	getSuccessor(id: number): TodoItem | null
	queryItems(input?: TodoQuery): TodoItem[]
	queryPage(input?: TodoQuery & { limit?: number; cursor?: string }): TodoPage
	snapshotItems(): TodoItem[]
}
export function createTodoStore(root = join(CLARA_DIR, "shared", "todos")): TodoHandle {
	if (root === ":memory:") root = join(CLARA_DIR, ".test-todos", randomUUID())
	const files = new TodoFileStore(
			root,
			root === join(CLARA_DIR, "shared", "todos") ? join(CLARA_DIR, "todos.sqlite") : undefined,
		),
		outbox = new TodoOutbox(files)
	const publicItem = ({ revision: _, successorId: __, dependentIds: ___, ...item }: TodoRecord): TodoItem =>
		structuredClone(item)
	const get = (id: number) => files.get(requiredId(id))
	const matches = (item: TodoItem, input: TodoQuery) =>
		(input.done === undefined || item.done === input.done) &&
		(!input.displayQuery || todoMatchesDisplaySearch(item, input.displayQuery)) &&
		(!input.query?.trim() || itemMatchesQuery(item, input.query.trim()))
	const compare = (a: TodoItem, b: TodoItem) =>
		Number(a.done) - Number(b.done) || a.sortOrder - b.sortOrder || a.id - b.id
	function validateDependencies(id: number | null, dependencies: number[], done: boolean): void {
		if (id !== null && dependencies.includes(id)) throw new Error("todo cannot depend on itself")
		const incomplete: number[] = []
		for (const dependency of dependencies) {
			const item = get(dependency)
			if (!item) throw new Error(`dependency todo ${dependency} does not exist`)
			if (!item.done) incomplete.push(dependency)
		}
		if (done && incomplete.length)
			throw new Error(`todo is blocked by incomplete dependencies: ${incomplete.join(", ")}`)
		if (id !== null) {
			const seen = new Set<number>(),
				stack = [...dependencies]
			while (stack.length) {
				const next = stack.pop()!
				if (next === id) throw new Error("todo dependencies cannot contain cycles")
				if (seen.has(next)) continue
				seen.add(next)
				const item = get(next)
				if (item) stack.push(...item.dependencyIds)
			}
		}
	}
	function event(
		item: TodoItem,
		kind: "created" | "updated" | "completed" | "reopened",
		now: number,
		context?: TodoMutationContext,
	): TodoOutboxRecord {
		return newTodoEvent(
			{
				id: `todo:${randomUUID()}`,
				kind: "todo",
				occurredAt: now,
				payload: {
					event: kind,
					todoId: item.id,
					title: item.title,
					description: item.description,
					done: item.done,
					priority: item.priority,
					tags: item.tags,
					dependencyIds: item.dependencyIds,
					dueAt: item.dueAt,
					archived: item.archivedAt !== null,
					recurrenceSeriesId: item.recurrenceSeriesId,
					recurrenceParentId: item.recurrenceParentId,
					recurrenceIndex: item.recurrenceIndex,
					source: context?.devicePubkey ? "android" : "core",
				},
				...(context?.devicePubkey ? { devicePubkey: context.devicePubkey } : {}),
				...(context?.automationLineage?.length ? { lineageRuleIds: context.automationLineage } : {}),
			},
			now,
		)
	}
	function commit(writes: TodoRecord[], deletes: number[], events: TodoOutboxRecord[]): void {
		// Each dependency owns reciprocal links, so deleting an active task does not scan archive bodies.
		const changed = new Map(writes.map((item) => [item.id, item]))
		const link = (dependencyId: number, dependentId: number, add: boolean) => {
			if (deletes.includes(dependencyId)) return
			let dependency = changed.get(dependencyId)
			if (!dependency) {
				const saved = get(dependencyId)
				if (!saved) throw new Error(`Dependency ${dependencyId} is unavailable`)
				dependency = { ...saved, revision: saved.revision + 1 }
				changed.set(dependencyId, dependency)
			}
			dependency.dependentIds = dependency.dependentIds.filter((id) => id !== dependentId)
			if (add) dependency.dependentIds.push(dependentId)
			dependency.dependentIds.sort((a, b) => a - b)
		}
		for (const item of writes) {
			const previous = get(item.id)?.dependencyIds ?? []
			for (const id of previous) if (!item.dependencyIds.includes(id)) link(id, item.id, false)
			for (const id of item.dependencyIds) if (!previous.includes(id)) link(id, item.id, true)
		}
		for (const id of deletes) for (const dependency of get(id)?.dependencyIds ?? []) link(dependency, id, false)
		files.commit([...changed.values()], deletes, events)
		publishSyncAvailable(null, "todos")
		requestAutomationScheduleRefresh()
		queueMicrotask(notifyWakeListeners)
	}
	function fields(input: Parameters<typeof normalizedFields>[0]) {
		const stored = normalizedFields(input)
		return {
			title: stored.title,
			description: stored.description,
			priority: stored.priority,
			tags: JSON.parse(stored.tags) as string[],
			dependencyIds: stored.dependencyIds,
			dueAt: stored.dueAt === null ? null : (JSON.parse(stored.dueAt) as TodoDateParts),
			metadata: JSON.parse(stored.metadata) as JsonObject,
			recurrence: stored.recurrenceRule,
		}
	}
	function successor(
		item: TodoRecord,
		now: number,
		context?: TodoMutationContext,
	): { record: TodoRecord; events: TodoOutboxRecord[] } | null {
		if (item.successorId !== null) {
			if (get(item.successorId)) return null
			item.successorId = null
		}
		if (!item.recurrence || !item.dueAt) return null
		const nextDue = nextRecurrenceDateParts(item.dueAt, item.recurrence) as TodoDateParts | null,
			rule = remainingRecurrenceRule(item.recurrence)
		if (!nextDue || !rule) return null
		const [id] = files.allocate(1, item.sortOrder)
		item.successorId = id
		const record: TodoRecord = {
			...structuredClone(item),
			id,
			revision: 0,
			successorId: null,
			dependentIds: [],
			done: false,
			dueAt: nextDue,
			recurrence: rule,
			recurrenceSeriesId: item.recurrenceSeriesId ?? randomUUID(),
			recurrenceParentId: item.id,
			recurrenceIndex: item.recurrenceIndex + 1,
			createdAt: now,
			updatedAt: now,
			completedAt: null,
			archivedAt: null,
		}
		return { record, events: [event(record, "created", now, context)] }
	}
	const handle: TodoHandle = {
		files,
		outbox,
		close() {
			files.records.clear()
		},
		createItem(input, context) {
			files.prepareMutation()
			const now = Date.now(),
				stored = fields(input),
				done = input.done === true
			validateDependencies(null, stored.dependencyIds, done)
			let max = files.allocation().sortHighWater
			if (input.sortOrder === undefined || input.sortOrder === null)
				for (const item of files.iterate(false)) max = Math.max(max, item.sortOrder)
			const sortOrder = input.sortOrder ?? max + 1
			if (!Number.isFinite(sortOrder)) throw new Error("sortOrder must be finite")
			const [id] = files.allocate(1, sortOrder)
			const item: TodoRecord = {
				...stored,
				id,
				revision: 0,
				successorId: null,
				dependentIds: [],
				done,
				sortOrder,
				createdAt: now,
				updatedAt: now,
				completedAt: done ? now : null,
				archivedAt: input.archived === true ? now : null,
				recurrenceSeriesId: stored.recurrence ? randomUUID() : null,
				recurrenceParentId: null,
				recurrenceIndex: 0,
			}
			const next = done ? successor(item, now, context) : null
			commit(
				[item, ...(next ? [next.record] : [])],
				[],
				[event(item, "created", now, context), ...(next?.events ?? [])],
			)
			return publicItem(item)
		},
		updateItem(id, patch, context) {
			files.prepareMutation()
			const current = get(id)
			if (!current) return null
			const now = Date.now(),
				stored = fields({
					...current,
					...patch,
					title: Object.hasOwn(patch, "title") ? (patch.title ?? "") : current.title,
				})
			const done = Object.hasOwn(patch, "done") ? patch.done === true : current.done
			const changed =
				JSON.stringify([...stored.dependencyIds].sort()) !== JSON.stringify([...current.dependencyIds].sort())
			validateDependencies(id, stored.dependencyIds, done && (!current.done || changed))
			const item: TodoRecord = {
				...current,
				...stored,
				revision: current.revision + 1,
				done,
				sortOrder: patch.sortOrder ?? current.sortOrder,
				updatedAt: now,
				completedAt: done ? (current.completedAt ?? now) : null,
				archivedAt: Object.hasOwn(patch, "archived")
					? patch.archived === true
						? (current.archivedAt ?? now)
						: null
					: current.archivedAt,
				recurrenceSeriesId: current.recurrenceSeriesId ?? (stored.recurrence ? randomUUID() : null),
			}
			if (!Number.isFinite(item.sortOrder)) throw new Error("sortOrder must be finite")
			if (item.sortOrder !== current.sortOrder) files.allocate(0, item.sortOrder)
			const next = done && item.recurrence ? successor(item, now, context) : null
			commit(
				[item, ...(next ? [next.record] : [])],
				[],
				[
					event(
						item,
						!current.done && done ? "completed" : current.done && !done ? "reopened" : "updated",
						now,
						context,
					),
					...(next?.events ?? []),
				],
			)
			return publicItem(item)
		},
		deleteItem(id, context) {
			files.prepareMutation()
			const current = get(id)
			if (!current) return false
			const now = Date.now(),
				writes: TodoRecord[] = [],
				events: TodoOutboxRecord[] = []
			const related = new Set([
				...current.dependentIds,
				...(current.recurrenceParentId ? [current.recurrenceParentId] : []),
				...(current.successorId ? [current.successorId] : []),
			])
			for (const relatedId of related) {
				const item = get(relatedId)
				if (item && item.id !== id) {
					let changed = false
					if (item.dependencyIds.includes(id)) {
						item.dependencyIds = item.dependencyIds.filter((dependency) => dependency !== id)
						item.updatedAt = now
						events.push(event(item, "updated", now, context))
						changed = true
					}
					if (item.recurrenceParentId === id) {
						item.recurrenceParentId = null
						changed = true
					}
					if (item.successorId === id) {
						item.successorId = null
						changed = true
					}
					if (changed) {
						item.revision++
						writes.push(item)
					}
				}
			}
			commit(writes, [id], events)
			return true
		},
		getItem(id) {
			const item = get(id)
			return item ? publicItem(item) : null
		},
		getSuccessor(id) {
			const item = get(id)
			return item?.successorId ? handle.getItem(item.successorId) : null
		},
		queryItems(input = {}) {
			return [...files.iterate(input.archived ?? false)]
				.filter((item) => matches(item, input))
				.map(publicItem)
				.sort(compare)
		},
		snapshotItems() {
			return handle.queryItems({ archived: "all" })
		},
		queryPage(input = {}) {
			const limit = input.limit ?? 100
			if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)
				throw new Error("limit must be between 1 and 500")
			const signature = JSON.stringify([
				input.query?.trim() ?? "",
				input.done ?? null,
				input.archived ?? false,
				input.displayQuery?.trim() ?? "",
			])
			let after: { done: boolean; sortOrder: number; id: number } | null = null
			if (input.cursor) {
				try {
					const cursor = JSON.parse(Buffer.from(input.cursor, "base64url").toString()) as {
						signature: string
						after: { done: boolean; sortOrder: number; id: number } | null
					}
					if (
						cursor.signature !== signature ||
						!cursor.after ||
						typeof cursor.after.done !== "boolean" ||
						!Number.isFinite(cursor.after.sortOrder) ||
						!Number.isSafeInteger(cursor.after.id)
					)
						throw new Error()
					after = cursor.after
				} catch {
					throw new Error("Invalid todo cursor for these filters")
				}
			}
			const best: TodoItem[] = []
			const warnings: string[] = []
			for (const record of files.iterate(input.archived ?? false, (warning) => {
				if (warnings.length < 20) warnings.push(warning)
			}))
				if (matches(record, input) && (!after || compare(record, after as TodoItem) > 0)) {
					best.push(publicItem(record))
					best.sort(compare)
					if (best.length > limit + 1) best.pop()
				}
			const more = best.length > limit
			if (more) best.pop()
			const last = best.at(-1),
				nextCursor =
					more && last
						? Buffer.from(
								JSON.stringify({
									signature,
									after: { done: last.done, sortOrder: last.sortOrder, id: last.id },
								}),
							).toString("base64url")
						: null
			return { items: best, nextCursor, warnings }
		},
	}
	return handle
}
let todoHandle: TodoHandle | null = null
export function getTodoHandle(): TodoHandle {
	return (todoHandle ??= createTodoStore())
}
export function __setTodoHandleForTests(handle: TodoHandle | null): void {
	todoHandle = handle
}

function normalizedFields(input: {
	title: string
	description?: string
	priority?: TodoPriority
	tags?: string[]
	dependencyIds?: number[]
	dueAt?: JsonObject | null
	metadata?: JsonObject
	recurrence?: JsonObject | null
}) {
	const dependencyIds = normalizeDependencyIds(input.dependencyIds)
	const dueAt = input.dueAt === undefined || input.dueAt === null ? null : normalizeDueAt(input.dueAt)
	const recurrenceRule =
		input.recurrence === undefined || input.recurrence === null ? null : normalizeRecurrenceRule(input.recurrence)
	if (recurrenceRule && !dueAt) throw new Error("recurrence requires due_at")
	return {
		title: requiredText(input.title, "title"),
		description: typeof input.description === "string" ? input.description : "",
		priority: normalizePriority(input.priority),
		tags: JSON.stringify(normalizeTags(input.tags)),
		dependencyIds,
		dueAt: dueAt === null ? null : JSON.stringify(dueAt),
		metadata: encodeJsonObject(input.metadata ?? {}, "metadata"),
		recurrence: recurrenceRule === null ? null : JSON.stringify(recurrenceRule),
		recurrenceRule,
	}
}

function remainingRecurrenceRule(current: RecurrenceRule): RecurrenceRule | null {
	if (current.count === undefined) return current
	if (current.count <= 1) return null
	return { ...current, count: current.count - 1 }
}

function encodeJsonObject(value: JsonObject | undefined, field: string): string {
	if (typeof value !== "object" || value === null || Array.isArray(value))
		throw new Error(`${field} must be an object`)
	return JSON.stringify(value)
}
