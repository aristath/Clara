import type OpenAI from "openai"
import type { Skill } from "../instructions/skills"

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
	taskRunner?: (nameOrSlug: string, inputs?: Record<string, string>) => Promise<string>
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
		details.push(`[data]\n${JSON.stringify(result.data, null, 2)}`)
	}
	if (result.artifacts?.length) {
		details.push(`[artifacts]\n${JSON.stringify(result.artifacts, null, 2)}`)
	}
	return details.filter(Boolean).join("\n")
}
