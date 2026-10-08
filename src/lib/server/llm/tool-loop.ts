import type OpenAI from "openai"
import { errorMessage, formatLocalDateTimeWithWeekday, shouldShowToolStreamTrace, type RunMode } from "@clara/shared"
import { defaultWorkspace, expandPaths } from "../core/workspace"
import type { MCPServerConfig } from "$lib/types/settings"
import type { MCPPoolLease } from "../integrations/mcp-pool"
import { runModeInstruction } from "./run-mode"
import { llmString } from "./strings"
import type { ToolContext } from "../tools/registry"
import { toolResultToText } from "../tools/types"
import type { ToolPermissionScope } from "../tools/permissions"
import { streamLoopProtectedChatCompletion, type LoopProtectedChatOptions } from "./loop-protected-chat"
import { runAgent, type AgentStream } from "./agent/engine"
import type { ToolRunner } from "./agent/execute"
import { createRunToolExposure } from "../chat/tool-exposure"
import { toolJobRunId } from "../tools/jobs/service"

export type ToolLoopChunk =
	| { kind: "token"; text: string }
	| { kind: "tool-call"; name: string; args: string }
	| { kind: "tool-result"; name: string; result: string }
	| { kind: "done"; result: string }

type ToolLoopLogFn = (type: string, label: string | undefined, payload: string) => void

export interface StreamWithToolsOptions {
	systemPrompt?: string
	temperature?: number
	signal?: AbortSignal
	toolCtx?: ToolContext
	logFn?: ToolLoopLogFn
	workspace?: string
	runMode?: RunMode
	maxToolRounds?: number
	toolPermissionScope?: ToolPermissionScope
	loopGuard?: LoopProtectedChatOptions["loopGuard"]
	loopProtection?: Omit<LoopProtectedChatOptions, "signal" | "loopGuard">
	mcpServers?: MCPServerConfig[]
}

const DEFAULT_MAX_TOOL_ROUNDS = 40

/**
 * Drives the legacy tool loop over the shared agent engine. This is a thin
 * adapter: it builds the system prompt, tool list, transport, and tool runner,
 * then maps the engine's events onto the `ToolLoopChunk` stream its consumers
 * expect. Tool-call parsing is the backend's job (native `tool_calls`); there is
 * deliberately no app-side dialect recovery here.
 */
export async function* streamWithTools(
	client: OpenAI,
	model: string,
	userContent: string,
	mcpLease: MCPPoolLease,
	opts?: StreamWithToolsOptions,
): AsyncGenerator<ToolLoopChunk> {
	const toolExposure = createRunToolExposure({
		toolContext: opts?.toolCtx,
		mcpLease,
		mcpServers: opts?.mcpServers ?? [],
		permissionScope: opts?.toolPermissionScope,
		signal: opts?.signal,
	})
	const workspace = opts?.workspace ?? defaultWorkspace()
	const datePrefix = llmString("system.date_prefix", { datetime: formatLocalDateTimeWithWeekday() })
	const workspaceNote = llmString("system.workspace_note", { workspace })
	const baseSystem = `${datePrefix}\n${workspaceNote}\n${runModeInstruction(opts?.runMode ?? "balanced")}`
	const systemPrompt = opts?.systemPrompt ? `${baseSystem}\n\n${opts.systemPrompt}` : baseSystem
	const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
		{ role: "system" as const, content: systemPrompt },
		{ role: "user", content: userContent },
	]
	const maxRounds = Math.max(1, Math.min(100, Math.floor(opts?.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS)))

	const stream: AgentStream = (msgs, tools) =>
		streamLoopProtectedChatCompletion(
			client,
			{
				model,
				messages: msgs,
				tools: tools && tools.length > 0 ? tools : undefined,
				parallel_tool_calls: false,
				temperature: opts?.temperature,
				stream: true as const,
			},
			{ signal: opts?.signal, loopGuard: opts?.loopGuard, ...opts?.loopProtection },
		)

	const runId = toolJobRunId()
	let lastCallNeedsContinuation = true
	const run: ToolRunner = async (name, args, callId) => {
		lastCallNeedsContinuation = true
		try {
			const resolved = expandPaths(args, workspace)
			const result = await toolExposure.dispatch!(name, resolved, callId ?? toolJobRunId(), {
				runId,
				sessionId: opts?.toolCtx?.sessionId,
				workspace,
			})
			lastCallNeedsContinuation = typeof result === "string" || !result.ok || name !== "set_status"
			return typeof result !== "string" && !result.ok
				? `Error: ${toolResultToText(result)}`
				: toolResultToText(result)
		} catch (err) {
			return llmString("tool_results.execution_error", { tool_name: name, error: errorMessage(err) })
		}
	}

	const agent = runAgent({
		messages,
		tools: () => toolExposure.visibleTools(),
		maxRounds,
		stream,
		run,
		signal: opts?.signal,
		continueAfterTools: (content) => !content.trim() || lastCallNeedsContinuation,
	})

	let next = await agent.next()
	while (!next.done) {
		const event = next.value
		if (event.kind === "content") {
			yield { kind: "token", text: event.text }
		} else if (event.kind === "tool-start") {
			const args = event.call.arguments
			if (shouldShowToolStreamTrace(event.call.name)) yield { kind: "tool-call", name: event.call.name, args }
			opts?.logFn?.("tool_call", event.call.name, args)
		} else if (event.kind === "tool-result") {
			const result = typeof event.message.content === "string" ? event.message.content : ""
			if (shouldShowToolStreamTrace(event.call.name)) yield { kind: "tool-result", name: event.call.name, result }
			opts?.logFn?.("tool_result", event.call.name, result)
		}
		next = await agent.next()
	}

	const result = next.value
	if (result.stoppedReason === "max_rounds") {
		throw new Error(llmString("tool_errors.tool_loop.max_rounds", { max_rounds: maxRounds }))
	}
	opts?.logFn?.("llm_response", undefined, result.content)
	yield { kind: "done", result: result.content }
}
