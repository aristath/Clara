import type OpenAI from "openai"
import type { Skill } from "../instructions/skills"
import { llmString } from "../llm/strings"

export interface ToolResult {
	ok: boolean
	text: string
	data?: Record<string, unknown>
	artifacts?: Array<{ type: string; id?: string; path?: string; url?: string }>
}

export interface AgentRunOpts {
	agent?: string
	systemPrompt?: string
}

export interface TaskEnqueueOpts {
	inputs?: Record<string, string>
	title?: string
	dedupeKey?: string
	priority?: number
}

export interface ToolContext {
	skills?: Skill[]
	agentRunner?: (prompt: string, opts?: AgentRunOpts) => Promise<string>
	taskEnqueuer?: (nameOrSlug: string, opts?: TaskEnqueueOpts) => Promise<string>
}

export interface BuiltinTool {
	name: string
	definition: OpenAI.Chat.ChatCompletionTool
	execute: (args: Record<string, unknown>, ctx?: ToolContext) => Promise<string | ToolResult>
}

export function toolResultToText(result: string | ToolResult): string {
	if (typeof result === "string") return result
	const details: string[] = [result.text]
	if (result.data && Object.keys(result.data).length > 0) {
		details.push(`${llmString("tool_results.data_header")}\n${JSON.stringify(result.data, null, 2)}`)
	}
	if (result.artifacts?.length) {
		details.push(`${llmString("tool_results.artifacts_header")}\n${JSON.stringify(result.artifacts, null, 2)}`)
	}
	return details.filter(Boolean).join("\n")
}

export function requiredStringArg(value: unknown, field: string): string {
	if (typeof value !== "string") throw new Error(llmString("tool_errors.string_required", { field }))
	if (!value.trim()) throw new Error(llmString("tool_errors.field_required", { field }))
	return value
}

export function stringArg(value: unknown, field: string): string {
	if (typeof value !== "string") throw new Error(llmString("tool_errors.string_required", { field }))
	return value
}

export function optionalStringArg(value: unknown, field: string): string | undefined {
	if (value === undefined || value === null) return undefined
	if (typeof value !== "string") throw new Error(llmString("tool_errors.string_required", { field }))
	return value
}

export function optionalFiniteNumberArg(value: unknown, field: string): number | undefined {
	if (value === undefined || value === null || value === "") return undefined
	if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(llmString("tool_errors.finite_number_required", { field }))
	return value
}

export function optionalBooleanArg(value: unknown, field: string): boolean | undefined {
	if (value === undefined || value === null) return undefined
	if (typeof value !== "boolean") throw new Error(llmString("tool_errors.boolean_required", { field }))
	return value
}
