import type OpenAI from "openai"
import { toolRegistry } from "./native-registry.ts"
import type { JobOwner } from "./jobs/model"
import type { ToolPermissionScope } from "./permissions"
import type { ModelClient } from "../llm/native-request"
import type { MCPClientHandle } from "../integrations/mcp"
import type { ImagePart } from "@clara/shared"
import type { SpeechSettings } from "@clara/shared/speech"
import type { Skill } from "../instructions/skills"
import type { Settings, ToolPermissionProfileId } from "$lib/types/settings"
import { llmString } from "../llm/strings"
import { normalizeBoolean, normalizeNumber } from "./argument-normalization"

export interface ToolResult {
	ok: boolean
	text: string
	/** Image inspections for the current model request; never saved image attachments. */
	observations?: OpenAI.Chat.ChatCompletionMessageParam[]
	/** Internal canonical output reference; ignored by typed workflow consumers. */
	resultId?: string
	resultUpdatedAt?: number
	data?: Record<string, unknown>
	artifacts?: { type: string; id?: string; path?: string; url?: string }[]
	/** Saved assets to attach to the assistant message, independently of model text. */
	/** filename is a per-message display override; it never renames the saved asset. */
	attachments?: (Pick<ImagePart, "assetId" | "alt"> & {
		transcript?: string
		filename?: string
		speech?: SpeechSettings
	})[]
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

export interface ToolPublication {
	name: string
	callId: string
	owner: JobOwner
}

export interface ToolContext {
	/** The current host can execute the canonical agent workflow. */
	agentAvailable?: boolean
	/** Selected M4 model context consumed by the native child loop. */
	agentRuntime?: {
		client: ModelClient
		model: string
		mcpHandles: MCPClientHandle[]
		playbookCwd: string
		reasoningEffort?: string | null
		reasoningSettings?: Pick<Settings, "reasoningLevels" | "defaultReasoningEffort">
	}
	/** Actual caller identity; never recovered by parsing invocationId. */
	invocation?: Pick<ToolPublication, "callId" | "owner">
	permissionScope?: ToolPermissionScope
	/** Plain receipts owned by the existing caller's publication lifecycle. */
	publications?: ToolPublication[]
	/** The caller already expanded these arguments with its live cwd resolver. */
	pathsPrepared?: boolean
	/** Set by the inline runtime, never by model arguments. */
	/** Runtime-owned stable invocation identity, shared by immediate and recovered execution. */
	invocationId?: string
	/** Originating assistant message, including a message still streaming. */
	messageId?: number
	profile?: ToolPermissionProfileId
	/** Folder-task identity for the original direct-tool contracts. */
	playbookId?: string
	playbookRunId?: string
	/** Reduce observations only at the model boundary; direct workflow bodies retain typed data. */
	modelFacing?: boolean
	/** Runtime-owned observation budget, including the paging envelope. */
	maxResultBytes?: number
	signal?: AbortSignal
	skills?: Skill[]
	sessionId?: string
	parentJobId?: string
	parentIteration?: number
	/** Model-supported effort names, ordered lowest to highest. */
	reasoningLevels?: string[]
}

export function toolResultToText(result: string | ToolResult): string {
	return typeof result === "string" ? result : toolRegistry("result-text", { result })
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
