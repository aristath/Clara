import { firstNonEmpty } from "./strings.ts"
import type { TaskSchedulePolicy } from "./types.ts"

type FrontmatterValue = string | number | boolean | null

export interface TaskScheduleDraft {
	schedule: string | null
	schedulePolicy?: TaskSchedulePolicy
	error?: string
}

interface FrontmatterBlock {
	lines: string[]
	body: string
	newline: "\n" | "\r\n"
}

const SCHEDULE_KEYS = new Set(["schedule", "staleAfterSeconds", "runWhen", "priority"])

export function readTaskScheduleFromMarkdown(markdown: string): TaskScheduleDraft {
	try {
		const block = splitFrontmatter(markdown)
		const data = parseFrontmatterLines(block.lines)
		const schedule = scheduleValue(data.schedule)
		const schedulePolicy: TaskSchedulePolicy = {}
		if (typeof data.staleAfterSeconds === "number") schedulePolicy.staleAfterSeconds = data.staleAfterSeconds
		if (data.runWhen === "idle" || data.runWhen === "immediate") schedulePolicy.runWhen = data.runWhen
		if (typeof data.priority === "number") schedulePolicy.priority = data.priority
		return {
			schedule,
			...(Object.keys(schedulePolicy).length > 0 ? { schedulePolicy } : {}),
		}
	} catch (error) {
		return {
			schedule: null,
			error: error instanceof Error ? error.message : String(error),
		}
	}
}

export function updateTaskScheduleMarkdown(
	markdown: string,
	next: { schedule: string | null; schedulePolicy?: TaskSchedulePolicy },
): string {
	const block = splitFrontmatter(markdown)
	const nextLines = updateFrontmatterLines(block.lines, next)
	return `---${block.newline}${nextLines.join(block.newline)}${block.newline}---${block.body}`
}

function splitFrontmatter(markdown: string): FrontmatterBlock {
	const newline: "\n" | "\r\n" = markdown.includes("\r\n") ? "\r\n" : "\n"
	const normalized = markdown.replace(/\r\n/g, "\n")
	const match = /^---\n([\s\S]*?)\n---([\s\S]*)$/.exec(normalized)
	if (!match) throw new Error("Task markdown must start with frontmatter")
	return {
		lines: match[1].split("\n"),
		body: match[2].replace(/\n/g, newline),
		newline,
	}
}

function parseFrontmatterLines(lines: string[]): Record<string, FrontmatterValue> {
	const data: Record<string, FrontmatterValue> = {}
	for (const [index, line] of lines.entries()) {
		if (!line.trim()) continue
		const parts = /^([A-Za-z0-9_.-]+):(?:\s*(.*))?$/.exec(line)
		if (!parts) throw new Error(`Invalid metadata line ${index + 1}`)
		data[parts[1]] = parseScalar(parts[2] ?? "")
	}
	return data
}

function updateFrontmatterLines(
	lines: string[],
	next: { schedule: string | null; schedulePolicy?: TaskSchedulePolicy },
): string[] {
	const nextValues = scheduleFrontmatterValues(next)
	const updated: string[] = []
	const seen = new Set<string>()
	let insertAt = -1

	for (const line of lines) {
		const key = /^([A-Za-z0-9_.-]+):/.exec(line)?.[1]
		if (key === "schedule") insertAt = updated.length
		if (!key || !SCHEDULE_KEYS.has(key)) {
			updated.push(line)
			continue
		}
		if (Object.hasOwn(nextValues, key)) {
			updated.push(`${key}: ${formatScalar(nextValues[key])}`)
			seen.add(key)
		}
	}

	const missing = Object.keys(nextValues).filter((key) => !seen.has(key))
	if (missing.length > 0) {
		const insertLines = missing.map((key) => `${key}: ${formatScalar(nextValues[key])}`)
		if (insertAt >= 0) updated.splice(insertAt + 1, 0, ...insertLines)
		else updated.push(...insertLines)
	}

	return updated
}

function scheduleFrontmatterValues(next: {
	schedule: string | null
	schedulePolicy?: TaskSchedulePolicy
}): Record<string, FrontmatterValue> {
	const values: Record<string, FrontmatterValue> = { schedule: firstNonEmpty(next.schedule) ?? null }
	const policy = next.schedulePolicy
	if (policy?.staleAfterSeconds !== undefined) values.staleAfterSeconds = policy.staleAfterSeconds
	if (policy?.runWhen) values.runWhen = policy.runWhen
	if (policy?.priority !== undefined) values.priority = policy.priority
	return values
}

function scheduleValue(value: FrontmatterValue | undefined): string | null {
	return typeof value === "string" && value.trim() ? value.trim() : null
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
			// Fall through to the raw scalar.
		}
	}
	return trimmed
}

function formatScalar(value: FrontmatterValue): string {
	if (typeof value === "number" || typeof value === "boolean" || value === null) return String(value)
	return JSON.stringify(value)
}
