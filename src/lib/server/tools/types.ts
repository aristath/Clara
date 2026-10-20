import type OpenAI from "openai"
import type { ImagePart } from "@clara/shared"
import type { Skill } from "../instructions/skills"
import type { ToolPermissionProfileId } from "$lib/types/settings"
import type { JobOwner } from "./jobs/store"
import { llmString } from "../llm/strings"
import { normalizeBoolean, normalizeNumber } from "./argument-normalization"

export interface ToolResult {
	ok: boolean
	text: string
	/** Internal canonical output reference; ignored by typed workflow consumers. */
	resultId?: string
	resultUpdatedAt?: number
	/** Runtime-owned receipt, not inferred from provider output text. */
	execution?: { mode: "async"; jobId: string; status: "accepted" }
	data?: Record<string, unknown>
	artifacts?: { type: string; id?: string; path?: string; url?: string }[]
	/** Saved assets to attach to the assistant message, independently of model text. */
	/** filename is a per-message display override; it never renames the saved asset. */
	attachments?: (Pick<ImagePart, "assetId" | "alt"> & { transcript?: string; filename?: string })[]
}

export interface AgentRunOpts {
	reasoningEffort?: string
	agent?: string
	systemPrompt?: string
	signal?: AbortSignal
	parentSessionId?: string
	parentJobId?: string
	parentIteration?: number
	profile?: ToolPermissionProfileId
	workspace?: string
}

export interface ToolContext {
	/** Runtime-owned stable invocation identity, shared by immediate and recovered execution. */
	invocationId?: string
	/** Originating assistant message, including a message still streaming. */
	messageId?: number
	profile?: ToolPermissionProfileId
	/** Folder-task identity for the original direct-tool contracts. */
	playbookId?: string
	/** Runtime-owned idempotency and resume settings for immediate goal tools. */
	goalCallId?: string
	goalContinuation?: JobOwner["continuation"]
	/** Reduce observations only at the model boundary; direct workflow bodies retain typed data. */
	modelFacing?: boolean
	/** Runtime-owned observation budget, including the paging envelope. */
	maxResultBytes?: number
	/** Internal strip child jobs save speech without playing it. */
	mediaGenerationOnly?: boolean
	signal?: AbortSignal
	skills?: Skill[]
	sessionId?: string
	parentJobId?: string
	parentIteration?: number
	/** Model-supported effort names, ordered lowest to highest. */
	reasoningLevels?: string[]
	agentRunner?: (prompt: string, opts?: AgentRunOpts) => Promise<string>
}

export interface BuiltinTool {
	name: string
	definition: OpenAI.Chat.ChatCompletionTool
	// Handlers may be synchronous: many tools just read/write local state with nothing
	// to await. The registry always awaits the result, so a plain value is fine.
	execute: (args: Record<string, unknown>, ctx?: ToolContext) => Promise<string | ToolResult> | string | ToolResult
}

export function toolResultToText(result: string | ToolResult): string {
	if (typeof result === "string") return result
	const details: string[] = [result.text]
	if (result.data && Object.keys(result.data).length > 0) {
		details.push(`${llmString("tool_results.data_header")}\n${JSON.stringify(result.data)}`)
	}
	if (result.artifacts?.length) {
		details.push(`${llmString("tool_results.artifacts_header")}\n${JSON.stringify(result.artifacts)}`)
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

// Optional string arg, falling back to `fallback` when the arg is absent or blank.
// (A blank string must fall through to the fallback, which `??` would not do.)
export function stringArgOr(value: unknown, field: string, fallback: string): string {
	const arg = optionalStringArg(value, field)?.trim()
	if (arg) return arg
	return fallback
}

export function optionalFiniteNumberArg(value: unknown, field: string): number | undefined {
	if (value === undefined || value === null || value === "") return undefined
	value = normalizeNumber(value)
	if (typeof value !== "number" || !Number.isFinite(value))
		throw new Error(llmString("tool_errors.finite_number_required", { field }))
	return value
}

export function optionalBooleanArg(value: unknown, field: string): boolean | undefined {
	if (value === undefined || value === null) return undefined
	value = normalizeBoolean(value)
	if (typeof value !== "boolean") throw new Error(llmString("tool_errors.boolean_required", { field }))
	return value
}
