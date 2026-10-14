import { basename } from "node:path"
import type { Frontmatter, FrontmatterValue } from "./types"
import { PLAYBOOK_EXT } from "./types"
import type { StepOutputType, StepType } from "$lib/types/playbook"

const PLAYBOOK_KEYS = new Set([
	"id",
	"name",
	"description",
	"tags",
	"enabled",
	"schedule",
	"cwd",
	"statePath",
	"runAs",
	"staleAfterSeconds",
	"runWhen",
	"priority",
])

export const COMMON_STEP_KEYS = new Set([
	"id",
	"label",
	"dependsOn",
	"timeout",
	"resumePolicy",
	"idempotencyKey",
	"parent",
	"branch",
	"type",
])

export function playbookIdFromFilename(filename: string): string {
	return basename(filename, PLAYBOOK_EXT)
}

export function parseProperties(lines: string[], file: string): Frontmatter {
	const data: Frontmatter = {}
	for (const [index, line] of lines.entries()) {
		if (!line.trim()) continue
		const parts = /^([A-Za-z0-9_.-]+):(?:\s*(.*))?$/.exec(line)
		if (!parts) throw new Error(`Invalid metadata line ${index + 1} in ${file}`)
		if (Object.hasOwn(data, parts[1])) throw new Error(`Duplicate metadata key "${parts[1]}" in ${file}`)
		data[parts[1]] = parseScalar(parts[2] ?? "")
	}
	return data
}

export function assertKnownKeys(props: Frontmatter, allowed: Set<string>, file: string, context: string): void {
	for (const key of Object.keys(props)) {
		if (allowed.has(key)) continue
		throw new Error(`Unknown ${context} key "${key}" in ${file}`)
	}
}

export function parseFrontmatter(raw: string, file: string): { data: Frontmatter; body: string } {
	const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw)
	if (!match) throw new Error(`Playbook markdown ${file} must start with frontmatter`)

	const data = parseProperties(match[1].split(/\r?\n/), file)
	assertKnownKeys(data, PLAYBOOK_KEYS, file, "playbook metadata")

	let body = match[2]
	if (body.startsWith("\r\n")) body = body.slice(2)
	else if (body.startsWith("\n")) body = body.slice(1)
	return { data, body }
}

export function asString(value: FrontmatterValue | undefined, field: string, file: string): string {
	if (typeof value !== "string") throw new Error(`${field} must be a string in ${file}`)
	return value
}

export function optionalString(value: FrontmatterValue | undefined, field: string, file: string): string | undefined {
	if (value === undefined || value === null || value === "") return undefined
	return asString(value, field, file)
}

export function asBoolean(value: FrontmatterValue | undefined, field: string, file: string, fallback = false): boolean {
	if (value === undefined || value === null || value === "") return fallback
	if (typeof value !== "boolean") throw new Error(`${field} must be a boolean in ${file}`)
	return value
}

export function optionalNumber(value: FrontmatterValue | undefined, field: string, file: string): number | undefined {
	if (value === undefined || value === null || value === "") return undefined
	if (typeof value !== "number") throw new Error(`${field} must be a number in ${file}`)
	return value
}

export function scheduleValue(value: FrontmatterValue | undefined, file: string): string | null {
	if (value === undefined || value === null || value === "") return null
	return asString(value, "schedule", file)
}

export function outputType(value: FrontmatterValue | undefined, file: string): StepOutputType | undefined {
	if (value === undefined || value === null || value === "") return undefined
	const output = asString(value, "output", file)
	if (output === "text" || output === "json") return output
	throw new Error(`output must be "text" or "json" in ${file}`)
}

export function stepType(value: FrontmatterValue | undefined, file: string): StepType | undefined {
	if (value === undefined || value === null || value === "") return undefined
	const type = asString(value, "type", file)
	if (type === "prompt" || type === "magi" || type === "shell" || type === "tool") return type
	throw new Error(`type must be "prompt", "magi", "shell", or "tool" in ${file}`)
}

export function formatScalar(value: FrontmatterValue): string {
	if (typeof value === "number" || typeof value === "boolean" || value === null) return String(value)
	return JSON.stringify(value)
}

function parseScalar(value: string): FrontmatterValue {
	const trimmed = value.trim()
	if (!trimmed) return ""
	if (/^"|-?\d|true$|false$|null$/.test(trimmed)) {
		try {
			const parsed: unknown = JSON.parse(trimmed)
			if (
				typeof parsed === "string" ||
				typeof parsed === "number" ||
				typeof parsed === "boolean" ||
				parsed === null
			) {
				return parsed
			}
		} catch {
			// Fall back to the raw scalar below.
		}
	}
	return trimmed
}
