import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { getAppHandle, type AppHandle } from "./app-db"
import { ASSISTANT_DIR } from "./user-context"
import { deleteTaskMarkdownFile, readTaskMarkdownDir, writeTaskMarkdownFile } from "./task-markdown"
import {
	lintPipelineDefinition,
	validatePipelineDefinition,
	validateTaskDefinition,
} from "./task-pipeline-validation"
import type {
	DefinitionLintResult,
	PipelineDefinition,
	PipelineStep,
	TaskDefinition,
} from "$lib/types/task-pipeline"

const CORE_TASK_DIR = join(process.cwd(), "data", "tasks")
const CORE_PIPELINE_DIR = join(process.cwd(), "data", "pipelines")
const USER_TASK_DIR = join(ASSISTANT_DIR, "tasks")

export interface DefinitionStoreOptions {
	coreTaskDir?: string
	corePipelineDir?: string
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
		type: "prompt",
		timeout: 0,
		config: { prompt: "", outputType: "text" },
	})
}

export function createDefaultPipelineDefinition(name: string, existingIds: Iterable<string>): PipelineDefinition {
	return validatePipelineDefinition({
		id: uniqueDefinitionId(name, existingIds, "pipeline"),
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

function corePipelineDir(options: DefinitionStoreOptions): string {
	return options.corePipelineDir ?? CORE_PIPELINE_DIR
}

function readJsonDefinitions<T>(
	dir: string,
	validate: (input: unknown) => T,
): T[] {
	if (!existsSync(dir)) return []
	return readdirSync(dir, { withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
		.map((entry) => entry.name)
		.sort((a, b) => a.localeCompare(b))
		.map((filename) => {
			const file = join(dir, filename)
			try {
				return validate(JSON.parse(readFileSync(file, "utf8")))
			} catch (err: unknown) {
				const message = err instanceof Error ? err.message : String(err)
				throw new Error(`Invalid core definition ${file}: ${message}`)
			}
		})
}

function listCoreTasks(options: DefinitionStoreOptions = {}): TaskDefinition[] {
	return readTaskMarkdownDir(coreTaskDir(options))
}

function listUserTasks(options: DefinitionStoreOptions = {}): TaskDefinition[] {
	return readTaskMarkdownDir(userTaskDir(options))
}

function listCorePipelines(options: DefinitionStoreOptions = {}): PipelineDefinition[] {
	return readJsonDefinitions(corePipelineDir(options), validatePipelineDefinition)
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

export function isCorePipeline(id: string, options: DefinitionStoreOptions = {}): boolean {
	return listCorePipelines(options).some((pipeline) => pipeline.id === id)
}

export function listTasks(
	_app: AppHandle = getAppHandle(),
	options: DefinitionStoreOptions = {},
): TaskDefinition[] {
	const core = listCoreTasks(options)
	const user = listUserTasks(options)
	return mergeDefinitions(core, user)
}

export function getTask(
	id: string,
	_app: AppHandle = getAppHandle(),
	options: DefinitionStoreOptions = {},
): TaskDefinition | null {
	const core = listCoreTasks(options).find((task) => task.id === id)
	if (core) return core
	return listUserTasks(options).find((task) => task.id === id) ?? null
}

export function saveTask(
	task: TaskDefinition,
	_app: AppHandle = getAppHandle(),
	options: DefinitionStoreOptions = {},
): TaskDefinition {
	const normalized = validateTaskDefinition(task)
	if (isCoreTask(normalized.id, options)) {
		throw new Error(`Task "${normalized.id}" is core and must be edited in repo Markdown`)
	}
	return writeTaskMarkdownFile(userTaskDir(options), normalized)
}

export function deleteTask(
	id: string,
	app: AppHandle = getAppHandle(),
	options: DefinitionStoreOptions = {},
): boolean {
	if (isCoreTask(id, options)) throw new Error(`Task "${id}" is core and cannot be deleted from the app`)
	assertTaskCanBeDeleted(id, app, options)
	return deleteTaskMarkdownFile(userTaskDir(options), id)
}

export function listPipelines(
	app: AppHandle = getAppHandle(),
	options: DefinitionStoreOptions = {},
): PipelineDefinition[] {
	const core = listCorePipelines(options)
	const user = app.listPipelineDefinitions().map(validatePipelineDefinition)
	return mergeDefinitions(core, user)
}

export function getPipeline(
	id: string,
	app: AppHandle = getAppHandle(),
	options: DefinitionStoreOptions = {},
): PipelineDefinition | null {
	const core = listCorePipelines(options).find((pipeline) => pipeline.id === id)
	if (core) return core
	const pipeline = app.getPipelineDefinition(id)
	return pipeline ? validatePipelineDefinition(pipeline) : null
}

export function getPipelineByName(
	nameOrId: string,
	app: AppHandle = getAppHandle(),
	options: DefinitionStoreOptions = {},
): PipelineDefinition | null {
	const needle = nameOrId.trim().toLowerCase()
	if (!needle) return null
	return listPipelines(app, options).find((pipeline) =>
		pipeline.id.toLowerCase() === needle || pipeline.name.toLowerCase() === needle
	) ?? null
}

export function savePipeline(
	pipeline: PipelineDefinition,
	app: AppHandle = getAppHandle(),
	options: DefinitionStoreOptions = {},
): PipelineDefinition {
	const normalized = validatePipelineDefinition(pipeline)
	if (isCorePipeline(normalized.id, options)) {
		throw new Error(`Pipeline "${normalized.id}" is core and must be edited in repo JSON`)
	}
	if (normalized.enabled) {
		const result = lintPipelineDefinition(normalized, listTasks(app, options))
		if (!result.ok) throw new Error(result.errors.join("; "))
	}
	return app.upsertPipelineDefinition(normalized)
}

export function deletePipeline(
	id: string,
	app: AppHandle = getAppHandle(),
	options: DefinitionStoreOptions = {},
): boolean {
	if (isCorePipeline(id, options)) throw new Error(`Pipeline "${id}" is core and cannot be deleted from the app`)
	return app.deletePipelineDefinition(id)
}

function pipelinesReferencingTask(
	taskId: string,
	app: AppHandle,
	options: DefinitionStoreOptions,
): PipelineDefinition[] {
	return listPipelines(app, options).filter((pipeline) => stepsReferenceTask(pipeline.steps, taskId))
}

function stepsReferenceTask(steps: PipelineStep[], taskId: string): boolean {
	for (const step of steps) {
		if ((!step.type || step.type === "task") && step.task === taskId) return true
		if (step.type === "condition" && (stepsReferenceTask(step.yes, taskId) || stepsReferenceTask(step.no, taskId))) return true
		if ((step.type === "loop" || step.type === "until") && stepsReferenceTask(step.body, taskId)) return true
	}
	return false
}

export function assertTaskCanBeDeleted(
	id: string,
	app: AppHandle = getAppHandle(),
	options: DefinitionStoreOptions = {},
): void {
	const references = pipelinesReferencingTask(id, app, options)
	if (references.length === 0) return
	const names = references.map((pipeline) => `${pipeline.name} (${pipeline.id})`).join(", ")
	throw new Error(`Task "${id}" is used by pipeline${references.length === 1 ? "" : "s"}: ${names}`)
}

export function lintPipeline(
	id: string,
	app: AppHandle = getAppHandle(),
	options: DefinitionStoreOptions = {},
): DefinitionLintResult | null {
	const pipeline = getPipeline(id, app, options)
	if (!pipeline) return null
	return lintPipelineDefinition(pipeline, listTasks(app, options))
}
