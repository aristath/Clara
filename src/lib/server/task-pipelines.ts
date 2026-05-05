import { getAppHandle, type AppHandle } from "./app-db"
import {
	lintPipelineDefinition,
	validatePipelineDefinition,
	validateTaskDefinition,
} from "./task-pipeline-validation"
import type {
	DefinitionLintResult,
	PipelineDefinition,
	TaskDefinition,
} from "$lib/types/task-pipeline"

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

export function listTasks(app: AppHandle = getAppHandle()): TaskDefinition[] {
	return app.listTaskDefinitions().map(validateTaskDefinition)
}

export function getTask(id: string, app: AppHandle = getAppHandle()): TaskDefinition | null {
	const task = app.getTaskDefinition(id)
	return task ? validateTaskDefinition(task) : null
}

export function saveTask(task: TaskDefinition, app: AppHandle = getAppHandle()): TaskDefinition {
	const normalized = validateTaskDefinition(task)
	return app.upsertTaskDefinition(normalized)
}

export function deleteTask(id: string, app: AppHandle = getAppHandle()): boolean {
	assertTaskCanBeDeleted(id, app)
	return app.deleteTaskDefinition(id)
}

export function listPipelines(app: AppHandle = getAppHandle()): PipelineDefinition[] {
	return app.listPipelineDefinitions().map(validatePipelineDefinition)
}

export function getPipeline(id: string, app: AppHandle = getAppHandle()): PipelineDefinition | null {
	const pipeline = app.getPipelineDefinition(id)
	return pipeline ? validatePipelineDefinition(pipeline) : null
}

export function savePipeline(pipeline: PipelineDefinition, app: AppHandle = getAppHandle()): PipelineDefinition {
	const normalized = validatePipelineDefinition(pipeline)
	if (normalized.enabled) {
		const result = lintPipelineDefinition(normalized, listTasks(app))
		if (!result.ok) throw new Error(result.errors.join("; "))
	}
	return app.upsertPipelineDefinition(normalized)
}

export function deletePipeline(id: string, app: AppHandle = getAppHandle()): boolean {
	return app.deletePipelineDefinition(id)
}

function pipelinesReferencingTask(taskId: string, app: AppHandle): PipelineDefinition[] {
	return listPipelines(app).filter((pipeline) => pipeline.steps.some((step) => step.task === taskId))
}

export function assertTaskCanBeDeleted(id: string, app: AppHandle = getAppHandle()): void {
	const references = pipelinesReferencingTask(id, app)
	if (references.length === 0) return
	const names = references.map((pipeline) => `${pipeline.name} (${pipeline.id})`).join(", ")
	throw new Error(`Task "${id}" is used by pipeline${references.length === 1 ? "" : "s"}: ${names}`)
}

export function lintPipeline(id: string, app: AppHandle = getAppHandle()): DefinitionLintResult | null {
	const pipeline = getPipeline(id, app)
	if (!pipeline) return null
	return lintPipelineDefinition(pipeline, listTasks(app))
}
