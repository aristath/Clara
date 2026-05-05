import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"
import { validateTaskDefinition } from "./task-pipeline-validation"
import type { TaskDefinition, TaskOutputType, TaskType } from "$lib/types/task-pipeline"

type FrontmatterValue = string | number
type Frontmatter = Record<string, FrontmatterValue>

const TASK_EXT = ".md"
const TASK_ID_RE = /^[a-z0-9]([a-z0-9._-]*[a-z0-9])?$/

function taskIdFromFilename(filename: string): string {
	return basename(filename, TASK_EXT)
}

function parseFrontmatterScalar(value: string): FrontmatterValue {
	const trimmed = value.trim()
	if (!trimmed) return ""
	if (/^"|\d|-|true$|false$|null$/.test(trimmed)) {
		try {
			const parsed = JSON.parse(trimmed)
			if (typeof parsed === "string" || typeof parsed === "number") return parsed
		} catch {
			// Fall back to the raw scalar below.
		}
	}
	return trimmed
}

function parseFrontmatter(raw: string, file: string): { data: Frontmatter; body: string } {
	const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
	if (!match) throw new Error(`Task markdown ${file} must start with frontmatter`)

	const data: Frontmatter = {}
	for (const [index, line] of match[1].split(/\r?\n/).entries()) {
		if (!line.trim()) continue
		const parts = line.match(/^([A-Za-z0-9_-]+):(?:\s*(.*))?$/)
		if (!parts) throw new Error(`Invalid frontmatter line ${index + 2} in ${file}`)
		data[parts[1]] = parseFrontmatterScalar(parts[2] ?? "")
	}

	let body = match[2]
	if (body.startsWith("\r\n")) body = body.slice(2)
	else if (body.startsWith("\n")) body = body.slice(1)
	return { data, body }
}

function asString(value: FrontmatterValue | undefined, field: string, file: string): string {
	if (typeof value !== "string") throw new Error(`${field} must be a string in ${file}`)
	return value
}

function optionalString(value: FrontmatterValue | undefined, field: string, file: string): string | undefined {
	if (value === undefined || value === "") return undefined
	return asString(value, field, file)
}

function asNumber(value: FrontmatterValue | undefined, field: string, file: string, fallback: number): number {
	if (value === undefined || value === "") return fallback
	if (typeof value !== "number") throw new Error(`${field} must be a number in ${file}`)
	return value
}

function taskType(value: FrontmatterValue | undefined, file: string): TaskType {
	const type = asString(value, "type", file)
	if (type === "prompt" || type === "magi" || type === "shell") return type
	throw new Error(`type must be "prompt", "magi", or "shell" in ${file}`)
}

function outputType(value: FrontmatterValue | undefined, file: string): TaskOutputType | undefined {
	if (value === undefined || value === "") return undefined
	const output = asString(value, "output", file)
	if (output === "text" || output === "json") return output
	throw new Error(`output must be "text" or "json" in ${file}`)
}

function unfenceShellBody(body: string): string {
	const match = body.match(/^```(?:bash|sh|shell)?\r?\n([\s\S]*?)\r?\n```$/)
	return match ? match[1] : body
}

export function readTaskMarkdownFile(file: string): TaskDefinition {
	const { data, body } = parseFrontmatter(readFileSync(file, "utf8"), file)
	const id = taskIdFromFilename(file)
	const type = taskType(data.type, file)
	const description = optionalString(data.description, "description", file)
	const cwd = optionalString(data.cwd, "cwd", file)
	const output = outputType(data.output ?? data.outputType, file)
	const config = type === "shell"
		? {
				command: unfenceShellBody(body),
				...(cwd ? { cwd } : {}),
			}
		: {
				prompt: body,
				...(output ? { outputType: output } : {}),
			}
	return validateTaskDefinition({
		id,
		name: asString(data.name, "name", file).trim() || "Untitled task",
		description,
		type,
		timeout: asNumber(data.timeout, "timeout", file, 0),
		config,
	})
}

export function readTaskMarkdownDir(dir: string): TaskDefinition[] {
	if (!existsSync(dir)) return []
	return readdirSync(dir, { withFileTypes: true })
		.filter((entry) => entry.isFile() && entry.name.endsWith(TASK_EXT))
		.map((entry) => entry.name)
		.sort((a, b) => a.localeCompare(b))
		.map((filename) => readTaskMarkdownFile(join(dir, filename)))
}

function formatScalar(value: FrontmatterValue): string {
	return typeof value === "number" ? String(value) : JSON.stringify(value)
}

function taskBody(task: TaskDefinition): string {
	return "command" in task.config ? task.config.command : task.config.prompt
}

function taskFrontmatter(task: TaskDefinition): Frontmatter {
	const data: Frontmatter = {
		name: task.name,
		type: task.type,
		timeout: task.timeout,
	}
	if (task.description) data.description = task.description
	if ("prompt" in task.config && task.config.outputType) data.output = task.config.outputType
	if ("command" in task.config && task.config.cwd) data.cwd = task.config.cwd
	return data
}

export function taskMarkdownPath(dir: string, id: string): string {
	if (!TASK_ID_RE.test(id)) throw new Error(`Invalid task id "${id}"`)
	return join(dir, `${id}${TASK_EXT}`)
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

export function writeTaskMarkdownFile(dir: string, task: TaskDefinition): TaskDefinition {
	const normalized = validateTaskDefinition(task)
	mkdirSync(dir, { recursive: true })
	const data = taskFrontmatter(normalized)
	const lines = ["---", ...Object.entries(data).map(([key, value]) => `${key}: ${formatScalar(value)}`), "---", ""]
	writeFileAtomic(taskMarkdownPath(dir, normalized.id), `${lines.join("\n")}${taskBody(normalized)}`)
	return normalized
}

export function deleteTaskMarkdownFile(dir: string, id: string): boolean {
	const file = taskMarkdownPath(dir, id)
	if (!existsSync(file)) return false
	unlinkSync(file)
	return true
}
