import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { validateTaskDefinition } from "../validation"
import { taskToMarkdown } from "./format"
import { taskMarkdownToDefinition } from "./parse"
import { TASK_EXT, TASK_ID_RE } from "./types"
import type { TaskDefinition } from "$lib/types/task"

export interface TaskMarkdownReadResult {
	id: string
	file: string
	task?: TaskDefinition
	error?: string
}

export function readTaskMarkdownFile(file: string): TaskDefinition {
	return taskMarkdownToDefinition(readFileSync(file, "utf8"), file)
}

export function readTaskMarkdownSource(dir: string, id: string): string | null {
	const file = taskMarkdownPath(dir, id)
	if (!existsSync(file)) return null
	return readFileSync(file, "utf8")
}

export function readTaskMarkdownDir(dir: string): TaskDefinition[] {
	return readTaskMarkdownDirSafe(dir).flatMap((result) => (result.task ? [result.task] : []))
}

export function readTaskMarkdownDirSafe(dir: string): TaskMarkdownReadResult[] {
	if (!existsSync(dir)) return []
	return readdirSync(dir, { withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(TASK_EXT))
		.map((entry) => entry.name)
		.sort((a, b) => a.localeCompare(b))
		.map((filename) => {
			const file = join(dir, filename)
			try {
				const task = readTaskMarkdownFile(file)
				return { id: task.id, file, task }
			} catch (err: unknown) {
				return {
					id: basename(filename, TASK_EXT),
					file,
					error: err instanceof Error ? err.message : String(err),
				}
			}
		})
}

export function taskMarkdownPath(dir: string, id: string): string {
	if (!TASK_ID_RE.test(id)) throw new Error(`Invalid task id "${id}"`)
	return join(dir, `${id}${TASK_EXT}`)
}

export function taskMarkdownFileExists(dir: string, id: string): boolean {
	return existsSync(taskMarkdownPath(dir, id))
}

export function writeTaskMarkdownFile(dir: string, task: TaskDefinition): TaskDefinition {
	const normalized = validateTaskDefinition(task)
	mkdirSync(dir, { recursive: true })
	writeFileAtomic(taskMarkdownPath(dir, normalized.id), taskToMarkdown(normalized))
	return normalized
}

export function writeTaskMarkdownSource(dir: string, id: string, source: string): TaskDefinition {
	mkdirSync(dir, { recursive: true })
	const file = taskMarkdownPath(dir, id)
	const normalized = taskMarkdownToDefinition(source, file)
	writeFileAtomic(file, source.endsWith("\n") ? source : `${source}\n`)
	return normalized
}

export function deleteTaskMarkdownFile(dir: string, id: string): boolean {
	const file = taskMarkdownPath(dir, id)
	if (!existsSync(file)) return false
	unlinkSync(file)
	return true
}

export function writeFileAtomic(file: string, content: string): void {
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
