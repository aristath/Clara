import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { validatePipelineDefinition } from "./task-pipeline-validation"
import type { PipelineDefinition } from "$lib/types/task-pipeline"

const PIPELINE_EXT = ".json"
const PIPELINE_ID_RE = /^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/

function pipelineIdFromFilename(filename: string): string {
	return basename(filename, PIPELINE_EXT)
}

export function pipelineJsonPath(dir: string, id: string): string {
	if (!PIPELINE_ID_RE.test(id)) throw new Error(`Invalid pipeline id "${id}"`)
	return join(dir, `${id}${PIPELINE_EXT}`)
}

export function readPipelineJsonFile(file: string): PipelineDefinition {
	const pipeline = validatePipelineDefinition(JSON.parse(readFileSync(file, "utf8")))
	const expectedId = pipelineIdFromFilename(file)
	if (pipeline.id !== expectedId) {
		throw new Error(`Pipeline id "${pipeline.id}" must match filename "${expectedId}" in ${file}`)
	}
	return pipeline
}

export function readPipelineJsonDir(dir: string): PipelineDefinition[] {
	if (!existsSync(dir)) return []
	return readdirSync(dir, { withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(PIPELINE_EXT))
		.map((entry) => entry.name)
		.sort((a, b) => a.localeCompare(b))
		.map((filename) => readPipelineJsonFile(join(dir, filename)))
}

function writeFileAtomic(file: string, content: string): void {
	const temp = join(dirname(file), `.${basename(file)}.${process.pid}.${randomUUID()}.tmp`)
	try {
		writeFileSync(temp, content, "utf8")
		renameSync(temp, file)
	} catch (err) {
		try {
			if (existsSync(temp)) unlinkSync(temp)
		} catch {
			// Preserve the original write/rename failure.
		}
		throw err
	}
}

export function writePipelineJsonFile(dir: string, pipeline: PipelineDefinition): PipelineDefinition {
	const normalized = validatePipelineDefinition(pipeline)
	mkdirSync(dir, { recursive: true })
	writeFileAtomic(pipelineJsonPath(dir, normalized.id), `${JSON.stringify(normalized, null, "\t")}\n`)
	return normalized
}

export function deletePipelineJsonFile(dir: string, id: string): boolean {
	const file = pipelineJsonPath(dir, id)
	if (!existsSync(file)) return false
	unlinkSync(file)
	return true
}
