import { join } from "node:path"
import { mkdirSync, writeFileSync, rmSync, existsSync, readdirSync, readFileSync } from "node:fs"
import { TASKS_DIR } from "../core/paths"
import { appRoot } from "../core/app-root"
import {
	deleteTaskMarkdownFile,
	taskMarkdownPath,
	taskMarkdownFileExists,
	taskMarkdownToDefinition,
	taskToMarkdown,
	readTaskMarkdownDirSafe,
	readTaskMarkdownSource,
	writeTaskMarkdownFile,
	writeTaskMarkdownSource,
} from "./markdown"
import {
	lintTaskDefinition,
	validateTaskDefinition,
} from "./validation"
import {
	taskDirHasOrchestrator,
	getOrchestratorPath,
	readOrchestratorSource,
	readTaskJson,
	folderToTaskDefinition,
} from "./loader"
import type {
	DefinitionLintResult,
	TaskDefinition,
	TaskDefinitionEntry,
} from "$lib/types/task"

const CORE_TASK_DIR = join(appRoot(), "data", "tasks")
const USER_TASK_DIR = TASKS_DIR

export interface DefinitionStoreOptions {
	coreTaskDir?: string
	userTaskDir?: string
}

interface NamedDefinition {
	id: string
	name: string
}

export function toDefinitionId(name: string, fallback: string): string {
	return (
		name
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "") || fallback
	)
}

export function uniqueDefinitionId(name: string, existingIds: Iterable<string>, fallback: string): string {
	const taken = new Set(existingIds)
	const base = toDefinitionId(name, fallback)
	if (!taken.has(base)) return base
	for (let i = 2; ; i++) {
		const candidate = `${base}-${i}`
		if (!taken.has(candidate)) return candidate
	}
}

export function createDefaultTaskDefinition(name: string, existingIds: Iterable<string>): TaskDefinition {
	const id = uniqueDefinitionId(name, existingIds, "task")
	return validateTaskDefinition({
		id,
		name,
		enabled: false,
		schedule: null,
		cwd: "@/tasks/artifacts/{{task-id}}",
		steps: [],
	})
}

function coreTaskDir(options: DefinitionStoreOptions): string {
	return options.coreTaskDir ?? CORE_TASK_DIR
}

function userTaskDir(options: DefinitionStoreOptions): string {
	return options.userTaskDir ?? USER_TASK_DIR
}

function parseErrorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err)
}

function invalidTaskEntry(
	id: string,
	error: string,
	source: "core" | "user",
): TaskDefinitionEntry {
	return {
		id,
		name: id,
		enabled: false,
		schedule: null,
		steps: [],
		invalid: true,
		error,
		source,
	}
}

function isValidTaskEntry(task: TaskDefinitionEntry): task is TaskDefinition {
	return !("invalid" in task && task.invalid)
}

function listTaskEntriesFromDir(
	dir: string,
	source: "core" | "user",
): TaskDefinitionEntry[] {
	const mdEntries = readTaskMarkdownDirSafe(dir).map((result) => (
		result.task ?? invalidTaskEntry(result.id, result.error ?? "Invalid task definition", source)
	))

	const folderEntries: TaskDefinitionEntry[] = []
	try {
		if (existsSync(dir)) {
			const entries = readdirSync(dir, { withFileTypes: true })
			for (const entry of entries) {
				if (!entry.isDirectory()) continue
				const taskDir = join(dir, entry.name)
				if (!taskDirHasOrchestrator(taskDir)) continue
				try {
					const task = folderToTaskDefinition(taskDir, entry.name)
					folderEntries.push(task)
				} catch (err: unknown) {
					folderEntries.push(
						invalidTaskEntry(entry.name, err instanceof Error ? err.message : String(err), source),
					)
				}
			}
		}
	} catch {
		// Directory scan failed — fall back to markdown-only
	}

	return [...mdEntries, ...folderEntries]
}

function listCoreTaskEntries(options: DefinitionStoreOptions = {}): TaskDefinitionEntry[] {
	return listTaskEntriesFromDir(coreTaskDir(options), "core")
}

function listUserTaskEntries(options: DefinitionStoreOptions = {}): TaskDefinitionEntry[] {
	return listTaskEntriesFromDir(userTaskDir(options), "user")
}

function sortDefinitions<T extends NamedDefinition>(items: T[]): T[] {
	return [...items].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
}

function mergeDefinitions<T extends NamedDefinition>(core: T[], user: T[]): T[] {
	const byId = new Map<string, T>()
	for (const item of core) byId.set(item.id, item)
	for (const item of user) byId.set(item.id, item)
	return sortDefinitions([...byId.values()])
}

export function isCoreTask(id: string, options: DefinitionStoreOptions = {}): boolean {
	try {
		if (taskMarkdownFileExists(coreTaskDir(options), id)) return true
		const taskDir = join(coreTaskDir(options), id)
		return taskDirHasOrchestrator(taskDir)
	} catch {
		return false
	}
}

export function listTasks(options: DefinitionStoreOptions = {}): TaskDefinition[] {
	return listTaskEntries(options).filter(isValidTaskEntry)
}

export function listTaskEntries(options: DefinitionStoreOptions = {}): TaskDefinitionEntry[] {
	const core = listCoreTaskEntries(options)
	const user = listUserTaskEntries(options)
	return mergeDefinitions(core, user)
}

export function getTask(
	id: string,
	options: DefinitionStoreOptions = {},
): TaskDefinition | null {
	const task = getTaskEntry(id, options)
	return task && isValidTaskEntry(task) ? task : null
}

export function getTaskEntry(
	id: string,
	options: DefinitionStoreOptions = {},
): TaskDefinitionEntry | null {
	return listTaskEntries(options).find((task) => task.id === id) ?? null
}

export function getTaskByName(
	nameOrId: string,
	options: DefinitionStoreOptions = {},
): TaskDefinition | null {
	const needle = nameOrId.trim().toLowerCase()
	if (!needle) return null
	return listTasks(options).find((task) =>
		task.id.toLowerCase() === needle || task.name.toLowerCase() === needle
	) ?? null
}

export function saveTask(
	task: TaskDefinition,
	options: DefinitionStoreOptions = {},
): TaskDefinition {
	const normalized = validateTaskDefinition(task)
	if (normalized.enabled) {
		const result = lintTaskDefinition(normalized)
		if (!result.ok) throw new Error(result.errors.join("; "))
	}
	return writeTaskMarkdownFile(userTaskDir(options), normalized)
}

export function saveTaskMarkdown(
	id: string,
	markdown: string,
	options: DefinitionStoreOptions = {},
): TaskDefinition {
	const normalized = taskMarkdownToDefinition(markdown, taskMarkdownPath(userTaskDir(options), id))
	if (normalized.enabled) {
		const result = lintTaskDefinition(normalized)
		if (!result.ok) throw new Error(result.errors.join("; "))
	}
	return writeTaskMarkdownSource(userTaskDir(options), id, markdown)
}

export function saveOrchestrator(
	id: string,
	content: string,
	jsonContent?: string,
	options: DefinitionStoreOptions = {},
): TaskDefinition {
	if (jsonContent) {
		try {
			JSON.parse(jsonContent)
		} catch (err: unknown) {
			throw new Error(`task.json contains invalid JSON: ${err instanceof Error ? err.message : String(err)}`)
		}
	}
	const taskFolder = join(userTaskDir(options), id)
	// When no metadata is supplied (e.g. editing the script via the API), preserve the
	// existing task.json from the user override or core folder so name/schedule survive.
	const preservedJson = jsonContent
		?? readRawTaskJson(join(userTaskDir(options), id))
		?? readRawTaskJson(join(coreTaskDir(options), id))
	mkdirSync(taskFolder, { recursive: true })
	writeFileSync(join(taskFolder, "task.js"), content)
	if (preservedJson) {
		writeFileSync(join(taskFolder, "task.json"), preservedJson)
	}
	return folderToTaskDefinition(taskFolder, id)
}

function readRawTaskJson(taskFolder: string): string | undefined {
	const jsonPath = join(taskFolder, "task.json")
	if (!existsSync(jsonPath)) return undefined
	try {
		return readFileSync(jsonPath, "utf8")
	} catch {
		return undefined
	}
}

export function getTaskMarkdown(
	id: string,
	options: DefinitionStoreOptions = {},
): string | null {
	const userSource = readTaskMarkdownSource(userTaskDir(options), id)
	if (userSource !== null) return userSource
	const coreSource = readTaskMarkdownSource(coreTaskDir(options), id)
	if (coreSource !== null) return coreSource

	// Check folder-based tasks
	const userTaskFolder = join(userTaskDir(options), id)
	const coreTaskFolder = join(coreTaskDir(options), id)
	const userOrch = readOrchestratorSource(userTaskFolder)
	if (userOrch) return userOrch
	const coreOrch = readOrchestratorSource(coreTaskFolder)
	if (coreOrch) return coreOrch

	const task = getTask(id, options)
	return task ? taskToMarkdown(task) : null
}

export function deleteTask(
	id: string,
	options: DefinitionStoreOptions = {},
): boolean {
	const deleted = deleteTaskMarkdownFile(userTaskDir(options), id)
	if (deleted) return true

	// Try deleting folder-based task
	const taskFolder = join(userTaskDir(options), id)
	if (existsSync(taskFolder) && taskDirHasOrchestrator(taskFolder)) {
		rmSync(taskFolder, { recursive: true, force: true })
		return true
	}

	if (isCoreTask(id, options)) throw new Error(`Task "${id}" is core and cannot be deleted from the app`)
	return false
}

export function lintTask(
	id: string,
	options: DefinitionStoreOptions = {},
): DefinitionLintResult | null {
	const task = getTaskEntry(id, options)
	if (!task) return null
	if (!isValidTaskEntry(task)) return { ok: false, errors: [task.error], warnings: [] }
	return lintTaskDefinition(task)
}

export function taskDefinitionExists(
	id: string,
	options: DefinitionStoreOptions = {},
): boolean {
	if (getTaskEntry(id, options)) return true
	try {
		if (taskMarkdownFileExists(userTaskDir(options), id) || taskMarkdownFileExists(coreTaskDir(options), id)) return true
		const userDir = join(userTaskDir(options), id)
		const coreDir = join(coreTaskDir(options), id)
		if (taskDirHasOrchestrator(userDir)) return true
		if (taskDirHasOrchestrator(coreDir)) return true
		return false
	} catch (err: unknown) {
		console.warn(`Could not check task definition "${id}":`, parseErrorMessage(err))
		return false
	}
}
