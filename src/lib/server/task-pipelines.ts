import { join } from "node:path"
import { ASSISTANT_DIR } from "./user-context"
import {
	deletePipelineMarkdownFile,
	pipelineMarkdownPath,
	pipelineMarkdownToDefinition,
	pipelineToMarkdown,
	readPipelineMarkdownDir,
	readPipelineMarkdownSource,
	writePipelineMarkdownFile,
	writePipelineMarkdownSource,
} from "./pipeline-markdown"
import {
	lintPipelineDefinition,
	validatePipelineDefinition,
} from "./task-pipeline-validation"
import type {
	DefinitionLintResult,
	PipelineDefinition,
} from "$lib/types/task-pipeline"

const CORE_PIPELINE_DIR = join(process.cwd(), "data", "pipelines")
const USER_PIPELINE_DIR = join(ASSISTANT_DIR, "pipelines")

export interface DefinitionStoreOptions {
	corePipelineDir?: string
	userPipelineDir?: string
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

export function createDefaultPipelineDefinition(name: string, existingIds: Iterable<string>): PipelineDefinition {
	return validatePipelineDefinition({
		id: uniqueDefinitionId(name, existingIds, "pipeline"),
		name,
		enabled: false,
		schedule: null,
		steps: [],
	})
}

function corePipelineDir(options: DefinitionStoreOptions): string {
	return options.corePipelineDir ?? CORE_PIPELINE_DIR
}

function userPipelineDir(options: DefinitionStoreOptions): string {
	return options.userPipelineDir ?? USER_PIPELINE_DIR
}

function listCorePipelines(options: DefinitionStoreOptions = {}): PipelineDefinition[] {
	return readPipelineMarkdownDir(corePipelineDir(options))
}

function listUserPipelines(options: DefinitionStoreOptions = {}): PipelineDefinition[] {
	return readPipelineMarkdownDir(userPipelineDir(options))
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

export function isCorePipeline(id: string, options: DefinitionStoreOptions = {}): boolean {
	return listCorePipelines(options).some((pipeline) => pipeline.id === id)
}

export function listPipelines(options: DefinitionStoreOptions = {}): PipelineDefinition[] {
	const core = listCorePipelines(options)
	const user = listUserPipelines(options)
	return mergeDefinitions(core, user)
}

export function getPipeline(
	id: string,
	options: DefinitionStoreOptions = {},
): PipelineDefinition | null {
	const core = listCorePipelines(options).find((pipeline) => pipeline.id === id)
	if (core) return core
	return listUserPipelines(options).find((pipeline) => pipeline.id === id) ?? null
}

export function getPipelineByName(
	nameOrId: string,
	options: DefinitionStoreOptions = {},
): PipelineDefinition | null {
	const needle = nameOrId.trim().toLowerCase()
	if (!needle) return null
	return listPipelines(options).find((pipeline) =>
		pipeline.id.toLowerCase() === needle || pipeline.name.toLowerCase() === needle
	) ?? null
}

export function savePipeline(
	pipeline: PipelineDefinition,
	options: DefinitionStoreOptions = {},
): PipelineDefinition {
	const normalized = validatePipelineDefinition(pipeline)
	if (isCorePipeline(normalized.id, options)) {
		throw new Error(`Pipeline "${normalized.id}" is core and must be edited in repo Markdown`)
	}
	if (normalized.enabled) {
		const result = lintPipelineDefinition(normalized)
		if (!result.ok) throw new Error(result.errors.join("; "))
	}
	return writePipelineMarkdownFile(userPipelineDir(options), normalized)
}

export function savePipelineMarkdown(
	id: string,
	markdown: string,
	options: DefinitionStoreOptions = {},
): PipelineDefinition {
	if (isCorePipeline(id, options)) {
		throw new Error(`Pipeline "${id}" is core and must be edited in repo Markdown`)
	}
	const normalized = pipelineMarkdownToDefinition(markdown, pipelineMarkdownPath(userPipelineDir(options), id))
	if (normalized.enabled) {
		const result = lintPipelineDefinition(normalized)
		if (!result.ok) throw new Error(result.errors.join("; "))
	}
	return writePipelineMarkdownSource(userPipelineDir(options), id, markdown)
}

export function getPipelineMarkdown(
	id: string,
	options: DefinitionStoreOptions = {},
): string | null {
	const coreSource = readPipelineMarkdownSource(corePipelineDir(options), id)
	if (coreSource !== null) return coreSource
	const userSource = readPipelineMarkdownSource(userPipelineDir(options), id)
	if (userSource !== null) return userSource
	const pipeline = getPipeline(id, options)
	return pipeline ? pipelineToMarkdown(pipeline) : null
}

export function deletePipeline(
	id: string,
	options: DefinitionStoreOptions = {},
): boolean {
	if (isCorePipeline(id, options)) throw new Error(`Pipeline "${id}" is core and cannot be deleted from the app`)
	return deletePipelineMarkdownFile(userPipelineDir(options), id)
}

export function lintPipeline(
	id: string,
	options: DefinitionStoreOptions = {},
): DefinitionLintResult | null {
	const pipeline = getPipeline(id, options)
	if (!pipeline) return null
	return lintPipelineDefinition(pipeline)
}
