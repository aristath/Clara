import type OpenAI from "openai"
import { errorMessage, formatLocalDateTimeWithWeekday } from "@clara/shared"
import { defaultWorkspace, ensurePlaybookWorkspace, resolvePlaybookCwd, valueUsesPlaybookCwd } from "../core/workspace"
import type { MCPServerConfig } from "$lib/types/settings"
import type { MCPPoolLease } from "../integrations/mcp-pool"
import type { MCPClientHandle } from "../integrations/mcp"
import { llmString } from "./strings"
import type { ToolContext } from "../tools/registry"
import { toolResultToText } from "../tools/types"
import { toolImageMessages } from "../chat/messages"
import type { ToolPermissionScope } from "../tools/permissions"
import { streamLoopProtectedChatCompletion, type LoopProtectedChatOptions } from "./loop-protected-chat"
import { runAgent, type AgentStream } from "./agent/engine"
import type { ToolRunner } from "./agent/execute"
import { createRunToolExposure, toolInventoryMessage } from "../chat/tool-exposure"
import { createWorkingMemoryLoader } from "../chat/working-memory"
import { toolJobRunId } from "../tools/jobs/service"
import { materializeToolResult } from "../chat/tool-result-files"
import { boundedResultText, resultContextBudget } from "../tools/result-context"
import { assertRequestBudget, boundModelToolMessages, responseReserve } from "../chat/request-budget"
import { rollingContext } from "../chat/rolling-context"
import { contextSafetyMargin } from "../chat/context-budget"
import { fetchModelContextWindow } from "../integrations/llm"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { expandToolArguments } from "../tools/argument-paths"
import { memoryVocabularyContext } from "../memory/vocabulary-context"

export type ToolLoopChunk =
	| { kind: "token"; text: string }
	| { kind: "tool-call"; name: string; args: string }
	| { kind: "tool-result"; name: string; result: string }
	| { kind: "done"; result: string }

type ToolLoopLogFn = (type: string, label: string | undefined, payload: string) => void

export interface StreamWithToolsOptions {
	/** Data-only prompts neither advertise nor execute tools. Defaults to true. */
	useTools?: boolean
	contextWindow?: number
	maxTokens?: number
	systemPrompt?: string
	temperature?: number
	signal?: AbortSignal
	toolCtx?: ToolContext
	logFn?: ToolLoopLogFn
	workspace?: string
	playbookId?: string
	playbookCwd?: string
	playbookCwdResolver?: (playbookId: string) => string
	reasoningEffort?: string | null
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
	mcp: MCPPoolLease | MCPClientHandle[],
	opts?: StreamWithToolsOptions,
): AsyncGenerator<ToolLoopChunk> {
	// Playbook callers supply a handle snapshot; the playbook execution owns its lease.
	const mcpLease: MCPPoolLease = Array.isArray(mcp)
		? {
				handles: () => mcp,
				states: () => mcp.map((handle) => ({ name: handle.name, status: "available" as const })),
				ensureConnected: (name) => Promise.resolve(mcp.find((handle) => handle.name === name) ?? null),
				release: () => Promise.resolve(),
			}
		: mcp
	const contextWindow =
		opts?.contextWindow ??
		(typeof client.baseURL === "string" && typeof client.apiKey === "string"
			? await fetchModelContextWindow(
					client.baseURL,
					client.apiKey,
					model,
					opts?.signal ?? new AbortController().signal,
				)
			: null) ??
		64_000
	const resultBudget = resultContextBudget(contextWindow)
	const reserved = responseReserve(contextWindow, opts?.maxTokens)
	const toolExposure = createRunToolExposure({
		toolContext: opts?.toolCtx,
		mcpLease,
		mcpServers: opts?.mcpServers ?? [],
		permissionScope: opts?.toolPermissionScope,
		signal: opts?.signal,
	})
	if (opts?.useTools !== false) await toolExposure.prepareCommonTools?.()
	const workspace = opts?.workspace ?? defaultWorkspace()
	const playbookId = opts?.playbookId
	const playbookCwdResolver = opts?.playbookCwdResolver
	const playbookCwd = playbookId
		? (opts?.playbookCwd ?? playbookCwdResolver?.(playbookId) ?? resolvePlaybookCwd(playbookId))
		: undefined
	const datePrefix = llmString("system.date_prefix", { datetime: formatLocalDateTimeWithWeekday() })
	const workspaceNote = llmString("system.workspace_note", { workspace })
	const playbookWorkspaceNote = playbookId
		? `\n${llmString("system.playbook_workspace_note", { playbook_id: playbookId, playbook_cwd: playbookCwd })}`
		: ""
	const toolInstructions =
		opts?.useTools === false ? "" : `\n${llmString("system.tool_discovery")}\n${llmString("system.speech_usage")}`
	const baseSystem = `${datePrefix}\n${workspaceNote}${playbookWorkspaceNote}${toolInstructions}`
	const systemPrompt = opts?.systemPrompt ? `${baseSystem}\n\n${opts.systemPrompt}` : baseSystem
	const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
		{ role: "system" as const, content: systemPrompt },
		{ role: "user", content: userContent },
	]
	const maxRounds = Math.max(1, Math.min(100, Math.floor(opts?.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS)))
	const loadWorkingMemory = createWorkingMemoryLoader(opts?.toolCtx?.sessionId, opts?.toolPermissionScope)

	const stream: AgentStream = async function* (msgs, tools) {
		const requestMessages = [...msgs]
		if (opts?.useTools !== false) {
			const vocabulary = await memoryVocabularyContext(undefined, opts?.signal)
			if (vocabulary) requestMessages.splice(1, 0, { role: "system", content: vocabulary })
		}
		if (opts?.useTools !== false && toolExposure.availableToolNames)
			requestMessages.splice(1, 0, toolInventoryMessage(toolExposure))
		const memory = await loadWorkingMemory(resultBudget)
		if (memory) requestMessages.splice(1, 0, { role: "system", content: memory })
		const bounded = boundModelToolMessages(
			requestMessages,
			opts?.toolCtx?.sessionId ? getToolJobStore() : undefined,
			opts?.toolCtx?.sessionId ?? "",
			resultBudget,
		)
		assertRequestBudget(
			bounded.filter((message) => message.role === "system" || message.role === "user"),
			tools ?? [],
			contextWindow,
			reserved,
		)
		const projected = rollingContext(bounded, {
			tokenLimit: contextWindow - contextSafetyMargin(contextWindow) - reserved,
			tools,
		}).messages
		assertRequestBudget(projected, tools ?? [], contextWindow, reserved)
		yield* streamLoopProtectedChatCompletion(
			client,
			{
				model,
				messages: projected,
				max_tokens: reserved,
				tools: tools && tools.length > 0 ? tools : undefined,
				parallel_tool_calls: false,
				temperature: opts?.temperature,
				...(opts?.reasoningEffort
					? {
							reasoning_effort:
								opts.reasoningEffort as OpenAI.Chat.ChatCompletionCreateParamsStreaming["reasoning_effort"],
						}
					: {}),
				stream: true as const,
			},
			{ signal: opts?.signal, loopGuard: opts?.loopGuard, ...opts?.loopProtection },
		)
	}

	const runId = toolJobRunId()
	const run: ToolRunner = async (name, args, callId) => {
		if (opts?.useTools === false) throw new Error("Tools are disabled for this prompt")
		try {
			if (playbookCwd && valueUsesPlaybookCwd(args)) await ensurePlaybookWorkspace(playbookCwd)
			const resolved = expandToolArguments(name, args, {
				workspace,
				playbookId,
				playbookCwd,
				playbookCwdResolver,
			})
			const result = await toolExposure.dispatch!(name, resolved, callId ?? toolJobRunId(), {
				runId,
				sessionId: opts?.toolCtx?.sessionId,
				workspace,
				maxContextBytes: resultBudget,
			})
			const text =
				typeof result !== "string" && !result.ok
					? `Error: ${toolResultToText(result)}`
					: toolResultToText(result)
			const resultId = typeof result === "string" ? undefined : result.resultId
			const observations =
				typeof result === "string" || !result.ok ? [] : await toolImageMessages(result.attachments ?? [])
			try {
				const contextText = materializeToolResult({
					sessionId: opts?.toolCtx?.sessionId,
					toolCallId: callId ?? toolJobRunId(),
					result: text,
					resultId,
					resultUpdatedAt: typeof result === "string" ? undefined : result.resultUpdatedAt,
					maxContextBytes: resultBudget,
				}).contextResult
				return { text: contextText, observations }
			} catch {
				return { text: boundedResultText(text, resultId, resultBudget), observations }
			}
		} catch (err) {
			return llmString("tool_results.execution_error", { tool_name: name, error: errorMessage(err) })
		}
	}

	const agent = runAgent({
		messages,
		tools: () => (opts?.useTools === false ? [] : toolExposure.visibleTools()),
		maxRounds,
		stream,
		run,
		signal: opts?.signal,
		continueAfterTools: () => true,
		onTurnComplete: (calls) => toolExposure.completeStep?.(calls.map((call) => call.name)),
	})

	let next = await agent.next()
	while (!next.done) {
		const event = next.value
		if (event.kind === "content") {
			yield { kind: "token", text: event.text }
		} else if (event.kind === "tool-start") {
			const args = event.call.arguments
			yield { kind: "tool-call", name: event.call.name, args }
			opts?.logFn?.("tool_call", event.call.name, args)
		} else if (event.kind === "tool-result") {
			const result = typeof event.message.content === "string" ? event.message.content : ""
			yield { kind: "tool-result", name: event.call.name, result }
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
