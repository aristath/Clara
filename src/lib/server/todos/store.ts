import Database from "better-sqlite3"
import type { Database as DatabaseType } from "better-sqlite3"
import { randomUUID } from "node:crypto"
import { mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { enqueueAutomationEvent, ensureAutomationEventOutbox } from "../automations/event-outbox"
import { requestAutomationScheduleRefresh } from "../automations/reschedule-signal"
import { CLARA_DIR } from "../core/paths"
import { currentUserId } from "../core/users"
import { nextRecurrenceDateParts, normalizeRecurrenceRule, type RecurrenceRule } from "../events/store"
import { installSyncAvailableTriggers } from "../sync/change-signal"

const TODO_DB_PATH = join(CLARA_DIR, "todos.sqlite")

export type JsonObject = Record<string, unknown>

export type TodoPriority = "low" | "normal" | "high" | "urgent"
export const TODO_PRIORITIES: TodoPriority[] = ["low", "normal", "high", "urgent"]

interface TodoDateParts extends JsonObject {
	year: number
	month: number
	day: number
	hour?: number
	minute?: number
	second?: number
	timeZone?: string
}

export interface TodoItem {
	id: number
	title: string
	description: string
	done: boolean
	priority: TodoPriority
	tags: string[]
	dependencyIds: number[]
	dueAt: TodoDateParts | null
	metadata: JsonObject
	sortOrder: number
	createdAt: number
	updatedAt: number
	completedAt: number | null
	archivedAt: number | null
	recurrence: RecurrenceRule | null
	recurrenceSeriesId: string | null
	recurrenceParentId: number | null
	recurrenceIndex: number
}

export interface TodoItemInput {
	title: string
	description?: string
	done?: boolean
	priority?: TodoPriority
	tags?: string[]
	dependencyIds?: number[]
	dueAt?: JsonObject | null
	metadata?: JsonObject
	sortOrder?: number | null
	archived?: boolean
	recurrence?: JsonObject | null
}

export interface TodoItemPatch {
	title?: string
	description?: string
	done?: boolean
	priority?: TodoPriority
	tags?: string[]
	dependencyIds?: number[]
	dueAt?: JsonObject | null
	metadata?: JsonObject
	sortOrder?: number | null
	archived?: boolean
	recurrence?: JsonObject | null
}

export interface TodoQuery {
	query?: string
	done?: boolean
	archived?: boolean | "all"
}

/** Trusted mutation provenance supplied by Core integrations, never decoded
 * from user-editable todo metadata. */
export interface TodoMutationContext {
	devicePubkey?: string
	automationLineage?: string[]
}

interface TodoItemRow {
	id: number
	title: string
	description: string
	done: number
	priority: string
	tags: string
	due_at: string | null
	metadata: string
	sort_order: number
	created_at: number
	updated_at: number
	completed_at: number | null
	archived_at: number | null
	recurrence: string | null
	recurrence_series_id: string | null
	recurrence_parent_id: number | null
	recurrence_index: number
}

export interface TodoHandle {
	db: DatabaseType
	createItem(input: TodoItemInput, context?: TodoMutationContext): TodoItem
	updateItem(id: number, patch: TodoItemPatch, context?: TodoMutationContext): TodoItem | null
	deleteItem(id: number, context?: TodoMutationContext): boolean
	getItem(id: number): TodoItem | null
	queryItems(input?: TodoQuery): TodoItem[]
}

export function createTodoDb(path = TODO_DB_PATH): TodoHandle {
	if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true })
	const db = new Database(path)
	initializeTodoSchema(db)
	installSyncAvailableTriggers(db, currentUserId, [
		{ table: "todo_items", entity: "todos" },
		{ table: "todo_dependencies", entity: "todos" },
	])
	return buildTodoHandle(db)
}

let todoHandle: TodoHandle | null = null

export function getTodoHandle(): TodoHandle {
	todoHandle ??= createTodoDb()
	return todoHandle
}

export function __setTodoHandleForTests(handle: TodoHandle | null): void {
	todoHandle = handle
}

function initializeTodoSchema(db: DatabaseType): void {
	db.pragma("journal_mode = WAL")
	db.pragma("foreign_keys = ON")
	db.exec(`
	  CREATE TABLE IF NOT EXISTS todo_items (
	    id INTEGER PRIMARY KEY AUTOINCREMENT,
	    title TEXT NOT NULL,
	    description TEXT NOT NULL DEFAULT '',
	    done INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
	    priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
	    tags JSON NOT NULL DEFAULT '[]' CHECK (json_valid(tags)),
	    due_at JSON CHECK (due_at IS NULL OR json_valid(due_at)),
	    metadata JSON NOT NULL DEFAULT '{}' CHECK (json_valid(metadata)),
	    sort_order REAL NOT NULL DEFAULT 0,
	    created_at INTEGER NOT NULL,
	    updated_at INTEGER NOT NULL,
	    completed_at INTEGER,
	    archived_at INTEGER,
	    recurrence JSON CHECK (recurrence IS NULL OR json_valid(recurrence)),
	    recurrence_series_id TEXT,
	    recurrence_parent_id INTEGER REFERENCES todo_items(id) ON DELETE SET NULL,
	    recurrence_index INTEGER NOT NULL DEFAULT 0 CHECK (recurrence_index >= 0)
	  )
	`)
	const columns = db.prepare(`PRAGMA table_info(todo_items)`).all() as { name: string }[]
	const columnNames = new Set(columns.map((column) => column.name))
	if (!columnNames.has("archived_at")) db.exec(`ALTER TABLE todo_items ADD COLUMN archived_at INTEGER`)
	if (!columnNames.has("recurrence")) db.exec(`ALTER TABLE todo_items ADD COLUMN recurrence JSON`)
	if (!columnNames.has("recurrence_series_id")) db.exec(`ALTER TABLE todo_items ADD COLUMN recurrence_series_id TEXT`)
	if (!columnNames.has("recurrence_parent_id"))
		db.exec(
			`ALTER TABLE todo_items ADD COLUMN recurrence_parent_id INTEGER REFERENCES todo_items(id) ON DELETE SET NULL`,
		)
	if (!columnNames.has("recurrence_index"))
		db.exec(`ALTER TABLE todo_items ADD COLUMN recurrence_index INTEGER NOT NULL DEFAULT 0`)
	db.exec(`
	  CREATE UNIQUE INDEX IF NOT EXISTS idx_todo_recurrence_parent
	    ON todo_items(recurrence_parent_id)
	    WHERE recurrence_parent_id IS NOT NULL;
	  CREATE INDEX IF NOT EXISTS idx_todo_recurrence_series
	    ON todo_items(recurrence_series_id, recurrence_index);
	  CREATE INDEX IF NOT EXISTS idx_todo_archived
	    ON todo_items(archived_at, done, sort_order, id);
	`)
	db.exec(`
	  CREATE TABLE IF NOT EXISTS todo_dependencies (
	    todo_id INTEGER NOT NULL,
	    depends_on_id INTEGER NOT NULL,
	    created_at INTEGER NOT NULL,
	    PRIMARY KEY (todo_id, depends_on_id),
	    CHECK (todo_id <> depends_on_id),
	    FOREIGN KEY (todo_id) REFERENCES todo_items(id) ON DELETE CASCADE,
	    FOREIGN KEY (depends_on_id) REFERENCES todo_items(id) ON DELETE CASCADE
	  );
	  CREATE INDEX IF NOT EXISTS idx_todo_dependencies_depends_on_id
	    ON todo_dependencies(depends_on_id);
	`)
	backfillDependencyTable(db)
	ensureAutomationEventOutbox(db)
}

function buildTodoHandle(db: DatabaseType): TodoHandle {
	const insertItem = db.prepare(`
	  INSERT INTO todo_items
	    (title, description, done, priority, tags, due_at, metadata, sort_order, created_at, updated_at,
	     completed_at, archived_at, recurrence, recurrence_series_id, recurrence_parent_id, recurrence_index)
	  VALUES
	    (@title, @description, @done, @priority, @tags, @dueAt, @metadata, @sortOrder, @createdAt, @updatedAt,
	     @completedAt, @archivedAt, @recurrence, @recurrenceSeriesId, @recurrenceParentId, @recurrenceIndex)
	  RETURNING *
	`)
	const getItem = db.prepare(`SELECT * FROM todo_items WHERE id = ?`)
	const updateItem = db.prepare(`
	  UPDATE todo_items
	  SET title = @title,
	      description = @description,
	      done = @done,
	      priority = @priority,
	      tags = @tags,
	      due_at = @dueAt,
	      metadata = @metadata,
	      sort_order = @sortOrder,
	      updated_at = @updatedAt,
	      completed_at = @completedAt,
	      archived_at = @archivedAt,
	      recurrence = @recurrence,
	      recurrence_series_id = @recurrenceSeriesId,
	      recurrence_parent_id = @recurrenceParentId,
	      recurrence_index = @recurrenceIndex
	  WHERE id = @id
	  RETURNING *
	`)
	const getRecurrenceSuccessor = db.prepare(`SELECT * FROM todo_items WHERE recurrence_parent_id = ?`)
	const deleteItem = db.prepare(`DELETE FROM todo_items WHERE id = ?`)
	const listDependentIds = db.prepare(`
	  SELECT todo_id
	  FROM todo_dependencies
	  WHERE depends_on_id = ?
	`)
	const touchItem = db.prepare(`
	  UPDATE todo_items
	  SET updated_at = @updatedAt
	  WHERE id = @id
	`)
	const maxSortOrder = db.prepare(`SELECT COALESCE(MAX(sort_order), 0) AS max FROM todo_items`)
	const listItems = db.prepare(`
	  SELECT *
	  FROM todo_items
	  ORDER BY done ASC, sort_order ASC, id ASC
	`)
	const listDependencies = db.prepare(`
	  SELECT todo_id, depends_on_id
	  FROM todo_dependencies
	  ORDER BY todo_id ASC, depends_on_id ASC
	`)
	const getDependencies = db.prepare(`
	  SELECT depends_on_id
	  FROM todo_dependencies
	  WHERE todo_id = ?
	  ORDER BY depends_on_id ASC
	`)
	const getIncompleteDependencies = db.prepare(`
	  SELECT id
	  FROM todo_items
	  WHERE id IN (SELECT value FROM json_each(?))
	    AND done = 0
	  ORDER BY id ASC
	`)
	const deleteDependencies = db.prepare(`DELETE FROM todo_dependencies WHERE todo_id = ?`)
	const insertDependency = db.prepare(`
	  INSERT INTO todo_dependencies (todo_id, depends_on_id, created_at)
	  VALUES (@todoId, @dependsOnId, @createdAt)
	`)
	const createItemWithDependencies = db.transaction((input: TodoItemInput, context?: TodoMutationContext) => {
		const now = Date.now()
		const done = input.done === true
		const stored = storedFields(input)
		validateDependencies(db, null, stored.dependencyIds)
		if (done) validateCanComplete(stored.dependencyIds)
		const recurrenceSeriesId = stored.recurrenceRule ? randomUUID() : null
		const row = insertItem.get({
			...stored,
			done: done ? 1 : 0,
			sortOrder: input.sortOrder ?? nextSortOrder(),
			createdAt: now,
			updatedAt: now,
			completedAt: done ? now : null,
			archivedAt: input.archived === true ? now : null,
			recurrenceSeriesId,
			recurrenceParentId: null,
			recurrenceIndex: 0,
		}) as TodoItemRow
		replaceDependencies(row.id, stored.dependencyIds, now)
		const item = mapTodoItem(row, stored.dependencyIds)
		enqueueTodoMutation(item, "created", now, context)
		if (done) createRecurrenceSuccessor(item, now, context)
		return item
	})
	const updateItemWithDependencies = db.transaction(
		(id: number, patch: TodoItemPatch, context?: TodoMutationContext) => {
			const currentRow = getItem.get(requiredId(id)) as TodoItemRow | undefined
			if (!currentRow) return null
			const current = mapTodoItem(currentRow, dependencyIdsFor(id))
			const now = Date.now()
			const done = Object.hasOwn(patch, "done") ? patch.done === true : current.done
			const stored = storedFields({
				title: Object.hasOwn(patch, "title") ? (patch.title ?? "") : current.title,
				description: Object.hasOwn(patch, "description") ? (patch.description ?? "") : current.description,
				priority: Object.hasOwn(patch, "priority") ? patch.priority : current.priority,
				tags: Object.hasOwn(patch, "tags") ? patch.tags : current.tags,
				dependencyIds: Object.hasOwn(patch, "dependencyIds") ? patch.dependencyIds : current.dependencyIds,
				dueAt: Object.hasOwn(patch, "dueAt") ? patch.dueAt : current.dueAt,
				metadata: Object.hasOwn(patch, "metadata") ? patch.metadata : current.metadata,
				recurrence: Object.hasOwn(patch, "recurrence") ? patch.recurrence : current.recurrence,
			})
			validateDependencies(db, id, stored.dependencyIds)
			const dependenciesChanged =
				stored.dependencyIds.length !== current.dependencyIds.length ||
				stored.dependencyIds.some((dependencyId) => !current.dependencyIds.includes(dependencyId))
			if (done && (!current.done || dependenciesChanged)) validateCanComplete(stored.dependencyIds)
			const sortOrder =
				Object.hasOwn(patch, "sortOrder") && patch.sortOrder != null ? patch.sortOrder : current.sortOrder
			const completedAt = done ? (current.completedAt ?? now) : null
			const archivedAt = Object.hasOwn(patch, "archived")
				? patch.archived === true
					? (current.archivedAt ?? now)
					: null
				: current.archivedAt
			const recurrenceSeriesId = current.recurrenceSeriesId ?? (stored.recurrenceRule ? randomUUID() : null)
			const row = updateItem.get({
				id,
				...stored,
				done: done ? 1 : 0,
				sortOrder,
				updatedAt: now,
				completedAt,
				archivedAt,
				recurrenceSeriesId,
				recurrenceParentId: current.recurrenceParentId,
				recurrenceIndex: current.recurrenceIndex,
			}) as TodoItemRow
			replaceDependencies(id, stored.dependencyIds, now)
			const item = mapTodoItem(row, stored.dependencyIds)
			const mutation =
				!current.done && item.done ? "completed" : current.done && !item.done ? "reopened" : "updated"
			enqueueTodoMutation(item, mutation, now, context)
			if (done && stored.recurrenceRule) createRecurrenceSuccessor(item, now, context)
			return item
		},
	)
	const deleteItemWithDependencyTouch = db.transaction((id: number, context?: TodoMutationContext) => {
		const dependentIds = (listDependentIds.all(id) as { todo_id: number }[]).map((row) => row.todo_id)
		const deleted = deleteItem.run(id).changes > 0
		if (!deleted) return false
		const now = Date.now()
		for (const dependentId of dependentIds) {
			touchItem.run({ id: dependentId, updatedAt: now })
			const dependentRow = getItem.get(dependentId) as TodoItemRow | undefined
			if (dependentRow)
				enqueueTodoMutation(mapTodoItem(dependentRow, dependencyIdsFor(dependentId)), "updated", now, context)
		}
		return true
	})

	return {
		db,
		createItem(input, context) {
			const item = createItemWithDependencies(input, context)
			requestAutomationScheduleRefresh()
			return item
		},
		updateItem(id, patch, context) {
			const item = updateItemWithDependencies(id, patch, context)
			if (item) requestAutomationScheduleRefresh()
			return item
		},
		deleteItem(id, context) {
			const deleted = deleteItemWithDependencyTouch(requiredId(id), context)
			if (deleted) requestAutomationScheduleRefresh()
			return deleted
		},
		getItem(id) {
			const row = getItem.get(requiredId(id)) as TodoItemRow | undefined
			return row ? mapTodoItem(row, dependencyIdsFor(row.id)) : null
		},
		queryItems(input = {}) {
			const query = typeof input.query === "string" ? input.query.trim() : ""
			const dependenciesByTodoId = dependencyMap()
			return (listItems.all() as TodoItemRow[])
				.map((row) => mapTodoItem(row, dependenciesByTodoId.get(row.id) ?? []))
				.filter((item) => input.done === undefined || item.done === input.done)
				.filter((item) =>
					input.archived === "all"
						? true
						: input.archived === true
							? item.archivedAt !== null
							: item.archivedAt === null,
				)
				.filter((item) => !query || itemMatchesQuery(item, query))
		},
	}

	function createRecurrenceSuccessor(item: TodoItem, now: number, context?: TodoMutationContext): TodoItem | null {
		if (!item.recurrence || !item.dueAt) return null
		const existing = getRecurrenceSuccessor.get(item.id) as TodoItemRow | undefined
		if (existing) return mapTodoItem(existing, dependencyIdsFor(existing.id))
		const nextDueAt = nextRecurrenceDateParts(item.dueAt, item.recurrence) as TodoDateParts | null
		if (!nextDueAt) return null
		const nextRule = remainingRecurrenceRule(item.recurrence)
		if (!nextRule) return null
		const row = insertItem.get({
			title: item.title,
			description: item.description,
			done: 0,
			priority: item.priority,
			tags: JSON.stringify(item.tags),
			dueAt: JSON.stringify(nextDueAt),
			metadata: JSON.stringify(item.metadata),
			sortOrder: item.sortOrder,
			createdAt: now,
			updatedAt: now,
			completedAt: null,
			archivedAt: null,
			recurrence: JSON.stringify(nextRule),
			recurrenceSeriesId: item.recurrenceSeriesId ?? randomUUID(),
			recurrenceParentId: item.id,
			recurrenceIndex: item.recurrenceIndex + 1,
		}) as TodoItemRow
		replaceDependencies(row.id, item.dependencyIds, now)
		const successor = mapTodoItem(row, item.dependencyIds)
		enqueueTodoMutation(successor, "created", now, context)
		return successor
	}

	function enqueueTodoMutation(
		item: TodoItem,
		event: "created" | "updated" | "completed" | "reopened",
		now: number,
		context?: TodoMutationContext,
	): void {
		enqueueAutomationEvent(
			db,
			{
				id: `todo:${randomUUID()}`,
				kind: "todo",
				occurredAt: now,
				payload: {
					event,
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

	function dependencyIdsFor(id: number): number[] {
		return (getDependencies.all(id) as { depends_on_id: number }[]).map((row) => row.depends_on_id)
	}

	function validateCanComplete(dependencyIds: number[]): void {
		if (!dependencyIds.length) return
		const incomplete = getIncompleteDependencies.all(JSON.stringify(dependencyIds)) as { id: number }[]
		if (incomplete.length) {
			throw new Error(
				`todo is blocked by incomplete dependencies: ${incomplete.map((item) => item.id).join(", ")}`,
			)
		}
	}

	function dependencyMap(): Map<number, number[]> {
		const map = new Map<number, number[]>()
		for (const row of listDependencies.all() as { todo_id: number; depends_on_id: number }[]) {
			map.set(row.todo_id, [...(map.get(row.todo_id) ?? []), row.depends_on_id])
		}
		return map
	}

	function replaceDependencies(id: number, dependencyIds: number[], createdAt: number): void {
		deleteDependencies.run(id)
		for (const dependencyId of dependencyIds) {
			insertDependency.run({ todoId: id, dependsOnId: dependencyId, createdAt })
		}
	}

	function nextSortOrder(): number {
		const row = maxSortOrder.get() as { max: number }
		return row.max + 1
	}
}

function storedFields(input: {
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

export function itemMatchesQuery(item: TodoItem, query: string): boolean {
	const needles = queryTokens(query)
	if (!needles.length) return true
	const haystack = [
		item.title,
		item.description,
		item.priority,
		item.tags.join(" "),
		item.dependencyIds.join(" "),
		JSON.stringify(item.metadata),
		JSON.stringify(item.dueAt),
		JSON.stringify(item.recurrence),
		item.archivedAt === null ? "active" : "archived",
	]
		.join(" ")
		.toLocaleLowerCase()
	return needles.every((needle) => haystack.includes(needle))
}

function queryTokens(query: string): string[] {
	return query.toLocaleLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []
}

function mapTodoItem(row: TodoItemRow, dependencyIds: number[]): TodoItem {
	return {
		id: row.id,
		title: row.title,
		description: row.description,
		done: row.done === 1,
		priority: normalizePriority(row.priority),
		tags: normalizeTags(JSON.parse(row.tags)),
		dependencyIds,
		dueAt: row.due_at === null ? null : normalizeDueAt(JSON.parse(row.due_at)),
		metadata: JSON.parse(row.metadata) as JsonObject,
		sortOrder: row.sort_order,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		completedAt: row.completed_at,
		archivedAt: row.archived_at,
		recurrence: row.recurrence === null ? null : normalizeRecurrenceRule(JSON.parse(row.recurrence)),
		recurrenceSeriesId: row.recurrence_series_id,
		recurrenceParentId: row.recurrence_parent_id,
		recurrenceIndex: row.recurrence_index,
	}
}

function remainingRecurrenceRule(current: RecurrenceRule): RecurrenceRule | null {
	if (current.count === undefined) return current
	if (current.count <= 1) return null
	return { ...current, count: current.count - 1 }
}

function backfillDependencyTable(db: DatabaseType): void {
	const columns = db.prepare(`PRAGMA table_info(todo_items)`).all() as { name: string }[]
	if (!columns.some((column) => column.name === "dependency_ids")) return
	const count = db.prepare(`SELECT COUNT(*) AS count FROM todo_dependencies`).get() as { count: number }
	if (count.count > 0) return

	const insertDependency = db.prepare(`
	  INSERT OR IGNORE INTO todo_dependencies (todo_id, depends_on_id, created_at)
	  VALUES (@todoId, @dependsOnId, @createdAt)
	`)
	const itemIds = new Set((db.prepare(`SELECT id FROM todo_items`).all() as { id: number }[]).map((row) => row.id))
	const rows = db.prepare(`SELECT id, dependency_ids FROM todo_items`).all() as {
		id: number
		dependency_ids: string
	}[]
	const now = Date.now()
	const backfill = db.transaction(() => {
		for (const row of rows) {
			let dependencyIds: number[]
			try {
				dependencyIds = normalizeDependencyIds(JSON.parse(row.dependency_ids))
			} catch {
				continue
			}
			for (const dependencyId of dependencyIds) {
				if (dependencyId !== row.id && itemIds.has(dependencyId)) {
					insertDependency.run({ todoId: row.id, dependsOnId: dependencyId, createdAt: now })
				}
			}
		}
	})
	backfill()
}

function validateDependencies(db: DatabaseType, itemId: number | null, dependencyIds: number[]): void {
	if (itemId !== null && dependencyIds.includes(itemId)) throw new Error("todo cannot depend on itself")
	if (!dependencyIds.length) return

	const rows = getAllDependencyRows(db)
	const existingIds = new Set(
		(db.prepare(`SELECT id FROM todo_items`).all() as { id: number }[]).map((row) => row.id),
	)
	for (const dependencyId of dependencyIds) {
		if (!existingIds.has(dependencyId)) throw new Error(`dependency todo ${dependencyId} does not exist`)
	}
	if (itemId !== null && createsDependencyCycle(itemId, dependencyIds, rows)) {
		throw new Error("todo dependencies cannot contain cycles")
	}
}

function getAllDependencyRows(db: DatabaseType): { todo_id: number; depends_on_id: number }[] {
	return db.prepare(`SELECT todo_id, depends_on_id FROM todo_dependencies`).all() as {
		todo_id: number
		depends_on_id: number
	}[]
}

function createsDependencyCycle(
	itemId: number,
	dependencyIds: number[],
	rows: { todo_id: number; depends_on_id: number }[],
): boolean {
	const graph = new Map<number, number[]>()
	for (const row of rows) graph.set(row.todo_id, [...(graph.get(row.todo_id) ?? []), row.depends_on_id])
	graph.set(itemId, dependencyIds)
	const seen = new Set<number>()
	const stack = [...dependencyIds]
	while (stack.length) {
		const next = stack.pop()
		if (next === undefined) continue
		if (next === itemId) return true
		if (seen.has(next)) continue
		seen.add(next)
		stack.push(...(graph.get(next) ?? []))
	}
	return false
}

function encodeJsonObject(value: JsonObject | undefined, field: string): string {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error(`${field} must be an object`)
	}
	return JSON.stringify(value)
}

function normalizePriority(value: unknown): TodoPriority {
	if (value === undefined || value === null) return "normal"
	if (typeof value !== "string" || !TODO_PRIORITIES.includes(value as TodoPriority)) {
		throw new Error(`priority must be one of ${TODO_PRIORITIES.join(", ")}`)
	}
	return value as TodoPriority
}

function normalizeTags(value: unknown): string[] {
	if (value === undefined || value === null) return []
	if (!Array.isArray(value)) throw new Error("tags must be an array of strings")
	const tags: string[] = []
	for (const entry of value) {
		if (typeof entry !== "string") throw new Error("tags must be an array of strings")
		const trimmed = entry.trim()
		if (trimmed && !tags.includes(trimmed)) tags.push(trimmed)
	}
	return tags
}

function normalizeDependencyIds(value: unknown): number[] {
	if (value === undefined || value === null) return []
	if (!Array.isArray(value)) throw new Error("dependency_ids must be an array of positive integer ids")
	const ids: number[] = []
	for (const entry of value) {
		if (typeof entry !== "number" || !Number.isInteger(entry) || entry < 1) {
			throw new Error("dependency_ids must be an array of positive integer ids")
		}
		if (!ids.includes(entry)) ids.push(entry)
	}
	return ids
}

function normalizeDueAt(value: unknown): TodoDateParts {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("due_at must be an object")
	const parts = value as JsonObject
	const year = requiredDatePart(parts.year, "due_at.year", 1, 9999)
	const month = requiredDatePart(parts.month, "due_at.month", 1, 12)
	const day = requiredDatePart(parts.day, "due_at.day", 1, 31)
	const result: TodoDateParts = { year, month, day }
	const hour = optionalDatePart(parts.hour, "due_at.hour", 0, 23)
	const minute = optionalDatePart(parts.minute, "due_at.minute", 0, 59)
	const second = optionalDatePart(parts.second, "due_at.second", 0, 59)
	const timeZone = normalizeTimeZone(parts.timeZone, "due_at.timeZone")
	if (day > maxMonthDay(month, year)) throw new Error("due_at has invalid date parts")
	if (hour !== null) result.hour = hour
	if (minute !== null) result.minute = minute
	if (second !== null) result.second = second
	if (timeZone !== null) result.timeZone = timeZone
	return result
}

function normalizeTimeZone(value: unknown, field: string): string | null {
	if (value === undefined || value === null) return null
	if (typeof value !== "string" || !value.trim()) throw new Error(`${field} must be an IANA time-zone identifier`)
	const timeZone = value.trim()
	try {
		new Intl.DateTimeFormat("en-US", { timeZone }).format(0)
	} catch {
		throw new Error(`${field} must be an IANA time-zone identifier`)
	}
	return timeZone
}

function requiredDatePart(value: unknown, field: string, min: number, max: number): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
		throw new Error(`${field} must be an integer from ${min} to ${max}`)
	}
	return value
}

function optionalDatePart(value: unknown, field: string, min: number, max: number): number | null {
	if (value === undefined || value === null) return null
	return requiredDatePart(value, field, min, max)
}

function maxMonthDay(month: number, year: number): number {
	if (month === 2) return isLeapYear(year) ? 29 : 28
	return [4, 6, 9, 11].includes(month) ? 30 : 31
}

function isLeapYear(year: number): boolean {
	return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
}

function requiredText(value: unknown, field: string): string {
	if (typeof value !== "string") throw new Error(`${field} must be a string`)
	const trimmed = value.trim()
	if (!trimmed) throw new Error(`${field} is required`)
	return trimmed
}

function requiredId(value: number): number {
	if (!Number.isInteger(value) || value < 1) throw new Error("id must be a positive integer")
	return value
}
