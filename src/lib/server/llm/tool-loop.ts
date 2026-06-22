import type OpenAI from "openai"
import { errorMessage, formatLocalDateTimeWithWeekday, shouldShowToolStreamTrace, type RunMode } from "@clara/shared"
import { defaultWorkspace, ensureTaskWorkspace, expandPaths, resolveTaskCwd, valueUsesTaskCwd } from "../core/workspace"
import { callMCPTool, toOpenAITools, type MCPClientHandle } from "../integrations/mcp"
import { runModeInstruction } from "./run-mode"
import { llmString } from "./strings"
import { callBuiltinTool, getBuiltinToolDefinitions, type ToolContext } from "../tools/registry"
import { assertToolAllowed, filterToolsForProfile, type ToolPermissionScope } from "../tools/permissions"
import { streamLoopProtectedChatCompletion, type LoopProtectedChatOptions } from "./loop-protected-chat"
import { runAgent, type AgentStream } from "./agent/engine"
import type { ToolRunner } from "./agent/execute"

export type ToolLoopChunk =
	| { kind: "token"; text: string }
	| { kind: "tool-call"; name: string; args: string }
	| { kind: "tool-result"; name: string; result: string }
	| { kind: "done"; result: string }

type ToolLoopLogFn = (type: string, label: string | undefined, payload: string) => void

const AUTONOMY_DENIED_MUTATION_TOOLS = new Set(["event_item_add", "event_item_change", "event_item_remove"])

export interface AutonomyToolUseState {
	notifyUserCount: number
}

export function autonomyToolUseError(toolName: string, state: AutonomyToolUseState): string | null {
	if (AUTONOMY_DENIED_MUTATION_TOOLS.has(toolName)) {
		return "Autonomy may not mutate calendar events. Ask the user before changing event data."
	}
	if (toolName === "notify_user") {
		state.notifyUserCount += 1
		if (state.notifyUserCount > 1) return "Autonomy may send at most one user notification per turn."
	}
	return null
}

export interface StreamWithToolsOptions {
	systemPrompt?: string
	temperature?: number
	signal?: AbortSignal
	toolCtx?: ToolContext
	logFn?: ToolLoopLogFn
	workspace?: string
	taskId?: string
	taskCwd?: string
	taskCwdResolver?: (taskId: string) => string
	runMode?: RunMode
	maxToolRounds?: number
	toolPermissionScope?: ToolPermissionScope
	loopGuard?: LoopProtectedChatOptions["loopGuard"]
	loopProtection?: Omit<LoopProtectedChatOptions, "signal" | "loopGuard">
}

const DEFAULT_MAX_TOOL_ROUNDS = 40

/**
 * Drives the autonomy/task tool loop over the shared agent engine. This is a thin
 * adapter: it builds the system prompt, tool list, transport, and tool runner,
 * then maps the engine's events onto the `ToolLoopChunk` stream its consumers
 * expect. Tool-call parsing is the backend's job (native `tool_calls`); there is
 * deliberately no app-side dialect recovery here.
 */
export async function* streamWithTools(
	client: OpenAI,
	model: string,
	userContent: string,
	mcpHandles: MCPClientHandle[],
	opts?: StreamWithToolsOptions,
): AsyncGenerator<ToolLoopChunk> {
	const allTools = filterToolsForProfile(
		[...getBuiltinToolDefinitions(opts?.toolCtx), ...toOpenAITools(mcpHandles)],
		opts?.toolPermissionScope,
	)
	const workspace = opts?.workspace ?? defaultWorkspace()
	const taskId = opts?.taskId
	const taskCwdResolver = opts?.taskCwdResolver
	const taskCwd = taskId ? (opts?.taskCwd ?? taskCwdResolver?.(taskId) ?? resolveTaskCwd(taskId)) : undefined
	const datePrefix = llmString("system.date_prefix", { datetime: formatLocalDateTimeWithWeekday() })
	const workspaceNote = llmString("system.workspace_note", { workspace })
	const taskWorkspaceNote = taskId
		? `\n${llmString("system.task_workspace_note", { task_id: taskId, task_cwd: taskCwd })}`
		: ""
	const baseSystem = `${datePrefix}\n${workspaceNote}${taskWorkspaceNote}\n${runModeInstruction(opts?.runMode ?? "balanced")}`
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
				temperature: opts?.temperature,
				stream: true as const,
			},
			{ signal: opts?.signal, loopGuard: opts?.loopGuard, ...opts?.loopProtection },
		)

	const autonomyToolUseState: AutonomyToolUseState = { notifyUserCount: 0 }
	const run: ToolRunner = async (name, args) => {
		try {
			if (taskCwd && valueUsesTaskCwd(args)) await ensureTaskWorkspace(taskCwd)
			const resolved = expandPaths(args, { workspace, taskId, taskCwd, taskCwdResolver })
			assertToolAllowed(opts?.toolPermissionScope, name)
			if (opts?.toolPermissionScope?.profile === "autonomy") {
				const autonomyError = autonomyToolUseError(name, autonomyToolUseState)
				if (autonomyError) throw new Error(autonomyError)
			}
			return (
				(await callBuiltinTool(name, resolved, opts?.toolCtx)) ??
				(await callMCPTool(mcpHandles, name, resolved))
			)
		} catch (err) {
			return llmString("tool_results.execution_error", { tool_name: name, error: errorMessage(err) })
		}
	}

	const agent = runAgent({
		messages,
		tools: allTools.length > 0 ? allTools : undefined,
		maxRounds,
		stream,
		run,
		signal: opts?.signal,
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
