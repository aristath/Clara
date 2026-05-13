import { readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import type OpenAI from "openai"
import { appRoot } from "../core/app-root"

type LlmStringVars = Record<string, string | number | boolean | null | undefined>

interface LlmStringsCache {
	path: string
	mtimeMs: number
	strings: Record<string, string>
}

let cache: LlmStringsCache | null = null

export function llmStringsPath(): string {
	return join(appRoot(), "data", "llm-strings.json")
}

export function clearLlmStringsCacheForTests(): void {
	cache = null
}

export function llmString(key: string, vars: LlmStringVars = {}): string {
	const template = loadLlmStrings()[key]
	if (typeof template !== "string") {
		throw new Error(`Missing LLM string "${key}" in ${llmStringsPath()}`)
	}
	return renderLlmString(key, template, vars)
}

export function maybeLlmString(key: string, vars: LlmStringVars = {}): string | null {
	const template = loadLlmStrings()[key]
	return typeof template === "string" ? renderLlmString(key, template, vars) : null
}

export function applyLlmStringsToToolDefinition(
	definition: OpenAI.Chat.ChatCompletionTool,
	vars: LlmStringVars = {},
): OpenAI.Chat.ChatCompletionTool {
	const copy = structuredClone(definition) as OpenAI.Chat.ChatCompletionTool
	if (copy.type !== "function") return copy
	const name = copy.function.name
	copy.function.description = llmString(`tools.${name}.description`, vars)

	const properties = copy.function.parameters?.properties
	if (isRecord(properties)) {
		for (const [property, schema] of Object.entries(properties)) {
			if (!isRecord(schema)) continue
			if ("description" in schema) {
				schema.description = llmString(`tools.${name}.parameters.${property}.description`, vars)
			}
		}
	}
	return copy
}

function loadLlmStrings(): Record<string, string> {
	const path = llmStringsPath()
	const stat = statSync(path)
	if (cache && cache.path === path && cache.mtimeMs === stat.mtimeMs) return cache.strings
	const parsed = JSON.parse(readFileSync(path, "utf-8")) as unknown
	if (!isRecord(parsed) || !isRecord(parsed.strings)) {
		throw new Error(`Invalid LLM strings file: ${path}`)
	}
	const strings: Record<string, string> = {}
	for (const [key, value] of Object.entries(parsed.strings)) {
		if (typeof value !== "string") throw new Error(`LLM string "${key}" must be a string`)
		strings[key] = value
	}
	cache = { path, mtimeMs: stat.mtimeMs, strings }
	return strings
}

function renderLlmString(stringKey: string, template: string, vars: LlmStringVars): string {
	return template.replace(/\{\{([a-zA-Z0-9_.-]+)\}\}/g, (_match, key: string) => {
		if (!Object.hasOwn(vars, key)) {
			throw new Error(`Missing variable "${key}" for LLM string "${stringKey}"`)
		}
		const value = vars[key]
		return value === undefined || value === null ? "" : String(value)
	})
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}
