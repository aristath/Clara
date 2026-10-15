import Database from "better-sqlite3"
import { createHash } from "node:crypto"
import { lstatSync, mkdirSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { assertRealDirectory, writeAtomicFile } from "../files/atomic.ts"
import {
	parseTodo,
	parseState,
	readTodoJson,
	TodoRecords,
	todoRelativePath,
	type TodoRecord,
	type TodoState,
} from "./records.ts"
import { parseTodoOutbox, type TodoOutboxRecord } from "./outbox-records.ts"
import { outboxRelativePath } from "./file-store.ts"

interface MigrationState extends TodoState {
	migrationFingerprint: string
	migrationComplete: boolean
}
export function readTodoMigrationSource(root: string): {
	items: TodoRecord[]
	events: TodoOutboxRecord[]
	nextId: number
	sortHighWater: number
} {
	const db = new Database(join(root, "todos.sqlite"), { readonly: true, fileMustExist: true })
	try {
		db.pragma("query_only = ON")
		const table = (name: string) =>
			Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE name=? AND type='table'").get(name))
		if (!table("todo_items")) throw new Error("Source todos.sqlite has no todo_items table")
		const rows = db.prepare("SELECT * FROM todo_items ORDER BY id").all() as Record<string, unknown>[]
		if (rows.some((row) => row.done !== 0 && row.done !== 1)) throw new Error("Invalid source todo completion flag")
		const dependencies = new Map<number, number[]>()
		if (table("todo_dependencies"))
			for (const row of db
				.prepare("SELECT todo_id,depends_on_id FROM todo_dependencies ORDER BY todo_id,depends_on_id")
				.all() as { todo_id: number; depends_on_id: number }[])
				dependencies.set(row.todo_id, [...(dependencies.get(row.todo_id) ?? []), row.depends_on_id])
		const decode = (value: unknown, fallback: unknown): unknown => {
			if (value === undefined || value === null) return fallback
			if (typeof value !== "string") throw new Error("Malformed todo JSON source column")
			try {
				return JSON.parse(value)
			} catch {
				throw new Error("Malformed todo JSON source column")
			}
		}
		const items = rows.map((row) =>
			parseTodo({
				revision: 0,
				successorId: null,
				dependentIds: [],
				id: row.id,
				title: row.title,
				description: row.description ?? "",
				done: row.done === 1,
				priority: row.priority ?? "normal",
				tags: decode(row.tags, []),
				dependencyIds:
					dependencies.get(row.id as number) ??
					(table("todo_dependencies") ? [] : decode(row.dependency_ids, [])),
				dueAt: decode(row.due_at, null),
				metadata: decode(row.metadata, {}),
				sortOrder: row.sort_order ?? 0,
				createdAt: row.created_at,
				updatedAt: row.updated_at,
				completedAt: row.completed_at ?? null,
				archivedAt: row.archived_at ?? null,
				recurrence: decode(row.recurrence, null),
				recurrenceSeriesId: row.recurrence_series_id ?? null,
				recurrenceParentId: row.recurrence_parent_id ?? null,
				recurrenceIndex: row.recurrence_index ?? 0,
			}),
		)
		const byId = new Map(items.map((item) => [item.id, item]))
		for (const id of dependencies.keys()) if (!byId.has(id)) throw new Error("Orphan source todo dependency")
		for (const item of items) {
			for (const id of item.dependencyIds) {
				const dependency = byId.get(id)
				if (!dependency) throw new Error(`Missing dependency ${id} for todo ${item.id}`)
				dependency.dependentIds.push(item.id)
			}
			const seen = new Set<number>(),
				stack = [...item.dependencyIds]
			while (stack.length) {
				const id = stack.pop()!
				if (id === item.id) throw new Error("Source todo dependency cycle")
				if (seen.has(id)) continue
				seen.add(id)
				stack.push(...byId.get(id)!.dependencyIds)
			}
			if (item.recurrenceParentId !== null) {
				const parent = byId.get(item.recurrenceParentId)
				if (parent?.successorId !== null) throw new Error("Invalid source recurrence relationship")
				parent.successorId = item.id
			}
		}
		const events = table("automation_event_outbox")
			? (
					db.prepare("SELECT * FROM automation_event_outbox ORDER BY event_id").all() as Record<
						string,
						unknown
					>[]
				).map((row) => {
					const record = parseTodoOutbox({
						revision: 0,
						event: decode(row.event_json, null),
						createdAt: row.created_at,
						attempts: row.attempts,
						nextAttemptAt: row.next_attempt_at,
						lastError: row.last_error,
						deliveredAt: row.delivered_at,
					})
					if (record.event.id !== row.event_id) throw new Error("Source automation event identity mismatch")
					return record
				})
			: []
		const sequence = table("sqlite_sequence")
			? (db.prepare("SELECT seq FROM sqlite_sequence WHERE name='todo_items'").get() as
					| { seq: number }
					| undefined)
			: undefined
		if (sequence && (!Number.isSafeInteger(sequence.seq) || sequence.seq < 0))
			throw new Error("Invalid source todo allocation counter")
		return {
			items,
			events,
			nextId: items.reduce((maximum, item) => Math.max(maximum, item.id), sequence?.seq ?? 0) + 1,
			sortHighWater: items.reduce((maximum, item) => Math.max(maximum, item.sortOrder), 0),
		}
	} finally {
		db.close()
	}
}

/** Offline conversion with a bounded completion receipt, so reruns cannot resurrect later deletions. */
export function migrateTodos(root: string, options: { dryRun?: boolean; verify?: boolean } = {}) {
	const source = readTodoMigrationSource(root),
		destination = join(root, "shared", "todos"),
		files = new TodoRecords(destination)
	const fingerprint = createHash("sha256").update(JSON.stringify(source)).digest("hex")
	const state: MigrationState = {
		revision: 1,
		nextId: source.nextId,
		sortHighWater: source.sortHighWater,
		migrationFingerprint: fingerprint,
		migrationComplete: true,
	}
	const records = [
		...source.items.map((item) => ({
			path: todoRelativePath(item),
			value: item,
			parse: parseTodo,
		})),
		...source.events.map((event) => ({
			path: outboxRelativePath(event.event.id),
			value: event,
			parse: parseTodoOutbox,
		})),
	]
	parseState(state)
	assertRealDirectory(destination)
	const exists = (path: string) => Boolean(lstatSync(join(destination, path), { throwIfNoEntry: false }))
	let saved: MigrationState | undefined
	if (exists("state.json") || exists("state.json.bak")) saved = files.read("state.json", parseState) as MigrationState
	const verifyInventory = () => {
		const expected = new Set(records.map((record) => record.path))
		const scan = (directory: string): void => {
			const full = join(destination, directory)
			assertRealDirectory(full)
			if (!lstatSync(full, { throwIfNoEntry: false })) return
			for (const entry of readdirSync(full, { withFileTypes: true })) {
				const path = directory + "/" + entry.name
				if (entry.isSymbolicLink()) throw new Error(`Todo destination contains a symlink: ${path}`)
				if (entry.isDirectory()) scan(path)
				else if (/\.json(?:\.bak)?$/.test(entry.name) && !expected.has(path.replace(/\.bak$/, "")))
					throw new Error(`Unexpected todo destination record: ${path}`)
			}
		}
		for (const directory of ["active", "archived", "outbox", "operations"]) scan(directory)
	}
	const verify = () => {
		for (const record of [...records, { path: "state.json", value: state, parse: parseState }])
			for (const suffix of ["", ".bak"]) {
				const path = join(destination, record.path + suffix)
				if (!isDeepStrictEqual(readTodoJson<{ revision: number }>(path, record.parse), record.value))
					throw new Error(`Todo migration mismatch at ${record.path}; files preserved`)
				if ((lstatSync(path).mode & 0o777) !== 0o600)
					throw new Error(`Todo record must be private (0600): ${record.path}`)
			}
		verifyInventory()
		for (const directory of ["", "active", "archived", "outbox", "operations"]) {
			const stat = lstatSync(join(destination, directory))
			if (!stat.isDirectory() || (stat.mode & 0o777) !== 0o700)
				throw new Error("Todo directories must be private (0700)")
		}
		const guard = lstatSync(join(destination, "initialized"))
		if (!guard.isFile() || guard.isSymbolicLink() || (guard.mode & 0o777) !== 0o600)
			throw new Error("Todo initialization guard must be private")
	}
	if (options.verify) {
		verify()
		return { status: "verified", path: destination, todos: source.items.length, events: source.events.length }
	}
	if (saved?.migrationComplete && exists("initialized")) return { status: "preserved-existing", path: destination }
	if (saved && saved.migrationFingerprint !== fingerprint) return { status: "preserved-existing", path: destination }
	verifyInventory()
	// Preflight recovery-only files and unexpected placements before publishing anything.
	if (lstatSync(join(destination, "archived"), { throwIfNoEntry: false }))
		for (const item of source.items) {
			const expected = todoRelativePath(item)
			const alternatives = [
				`active/${item.id}.json`,
				...readdirSync(join(destination, "archived"), { withFileTypes: true })
					.filter((entry) => entry.isDirectory())
					.map((entry) => `archived/${entry.name}/${item.id}.json`),
			]
			if (alternatives.some((path) => path !== expected && (exists(path) || exists(path + ".bak"))))
				throw new Error(`Todo ${item.id} already exists at another destination; preserved`)
		}
	for (const record of records)
		for (const suffix of ["", ".bak"])
			if (
				exists(record.path + suffix) &&
				!isDeepStrictEqual(
					readTodoJson<{ revision: number }>(join(destination, record.path + suffix), record.parse),
					record.value,
				)
			)
				throw new Error(`Existing todo destination differs: ${record.path}; preserved`)
	if (options.dryRun)
		return { status: "would-migrate", path: destination, todos: source.items.length, events: source.events.length }
	for (const directory of ["active", "archived", "operations", "outbox"]) {
		assertRealDirectory(join(destination, directory))
		mkdirSync(join(destination, directory), { recursive: true, mode: 0o700 })
	}
	if (!saved) files.write("state.json", { ...state, revision: 0, migrationComplete: false }, parseState)
	for (const record of records) {
		const text = JSON.stringify(record.value, null, 2) + "\n"
		if (!exists(record.path + ".bak")) writeAtomicFile(join(destination, record.path + ".bak"), text, true)
		if (!exists(record.path)) writeAtomicFile(join(destination, record.path), text, true)
	}
	// Validate actual records before publishing the completion guard.
	for (const record of records)
		for (const suffix of ["", ".bak"])
			if (
				!isDeepStrictEqual(
					readTodoJson<{ revision: number }>(join(destination, record.path + suffix), record.parse),
					record.value,
				)
			)
				throw new Error(`Todo migration mismatch at ${record.path}; files preserved`)
	verifyInventory()
	if (!files.write("state.json", state, parseState))
		throw new Error("Todo migration state save incomplete; rerun before starting Core")
	writeAtomicFile(join(destination, "initialized"), "initialized\n")
	verify()
	return { status: "migrated", path: destination, todos: source.items.length, events: source.events.length }
}
