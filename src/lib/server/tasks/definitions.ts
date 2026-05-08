import { join } from "node:path"
import { ASSISTANT_DIR } from "../core/paths"
import { appRoot } from "../core/app-root"
import {
	deleteTaskMarkdownFile,
	taskMarkdownPath,
	taskMarkdownToDefinition,
	taskToMarkdown,
	readTaskMarkdownDir,
	readTaskMarkdownSource,
	writeTaskMarkdownFile,
	writeTaskMarkdownSource,
} from "./markdown"
import {
	lintTaskDefinition,
	validateTaskDefinition,
} from "./validation"
import type {
	DefinitionLintResult,
	TaskDefinition,
} from "$lib/types/task"

const CORE_TASK_DIR = join(appRoot(), "data", "tasks")
const USER_TASK_DIR = join(ASSISTANT_DIR, "tasks")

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
	return validateTaskDefinition({
		id: uniqueDefinitionId(name, existingIds, "task"),
		name,
		enabled: false,
		schedule: null,
		steps: [],
	})
}

function coreTaskDir(options: DefinitionStoreOptions): string {
	return options.coreTaskDir ?? CORE_TASK_DIR
}

function userTaskDir(options: DefinitionStoreOptions): string {
	return options.userTaskDir ?? USER_TASK_DIR
}

function listCoreTasks(options: DefinitionStoreOptions = {}): TaskDefinition[] {
	return readTaskMarkdownDir(coreTaskDir(options))
}

function listUserTasks(options: DefinitionStoreOptions = {}): TaskDefinition[] {
	return readTaskMarkdownDir(userTaskDir(options))
}

function sortDefinitions<T extends NamedDefinition>(items: T[]): T[] {
	return [...items].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
}

function mergeDefinitions<T extends NamedDefinition>(core: T[], user: T[]): T[] {
	const byId = new Map<string, T>()
	for (const item of user) byId.set(item.id, item)
	for (const item of core) byId.set(item.id, item)
	return sortDefinitions([...byId.values()])
}

export function isCoreTask(id: string, options: DefinitionStoreOptions = {}): boolean {
	return listCoreTasks(options).some((task) => task.id === id)
}

export function listTasks(options: DefinitionStoreOptions = {}): TaskDefinition[] {
	const core = listCoreTasks(options)
	const user = listUserTasks(options)
	return mergeDefinitions(core, user)
}

export function getTask(
	id: string,
	options: DefinitionStoreOptions = {},
): TaskDefinition | null {
	const core = listCoreTasks(options).find((task) => task.id === id)
	if (core) return core
	return listUserTasks(options).find((task) => task.id === id) ?? null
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
	if (isCoreTask(normalized.id, options)) {
		throw new Error(`Task "${normalized.id}" is core and must be edited in repo Markdown`)
	}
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
	if (isCoreTask(id, options)) {
		throw new Error(`Task "${id}" is core and must be edited in repo Markdown`)
	}
	const normalized = taskMarkdownToDefinition(markdown, taskMarkdownPath(userTaskDir(options), id))
	if (normalized.enabled) {
		const result = lintTaskDefinition(normalized)
		if (!result.ok) throw new Error(result.errors.join("; "))
	}
	return writeTaskMarkdownSource(userTaskDir(options), id, markdown)
}

export function getTaskMarkdown(
	id: string,
	options: DefinitionStoreOptions = {},
): string | null {
	const coreSource = readTaskMarkdownSource(coreTaskDir(options), id)
	if (coreSource !== null) return coreSource
	const userSource = readTaskMarkdownSource(userTaskDir(options), id)
	if (userSource !== null) return userSource
	const task = getTask(id, options)
	return task ? taskToMarkdown(task) : null
}

export function deleteTask(
	id: string,
	options: DefinitionStoreOptions = {},
): boolean {
	if (isCoreTask(id, options)) throw new Error(`Task "${id}" is core and cannot be deleted from the app`)
	return deleteTaskMarkdownFile(userTaskDir(options), id)
}

export function lintTask(
	id: string,
	options: DefinitionStoreOptions = {},
): DefinitionLintResult | null {
	const task = getTask(id, options)
	if (!task) return null
	return lintTaskDefinition(task)
}
