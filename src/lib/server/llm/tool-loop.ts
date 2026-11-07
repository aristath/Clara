import { nativeAgent, type ModelClient } from "./native-request"
import { isInnerProfile } from "@clara/shared"
import { trackSubconciousInference } from "../integrations/subconcious-activity"
import type OpenAI from "openai"
import { errorMessage } from "@clara/shared"
import { defaultWorkspace, resolvePlaybookCwd, valueUsesPlaybookCwd } from "../core/workspace"
import { ensurePlaybookWorkspace } from "../playbooks/durable-run-state"
import type { MCPServerConfig } from "$lib/types/settings"
import type { MCPPoolLease } from "../integrations/mcp-pool"
import type { MCPClientHandle } from "../integrations/mcp"
import { llmString } from "./strings"
import type { ToolContext } from "../tools/registry"
import { toolResultToText } from "../tools/types"
import { toolMediaMessages } from "../chat/messages"
import type { ToolPermissionScope } from "../tools/permissions"
import type { LoopProtectedChatOptions } from "./loop-protected-chat"
import { toolCallIds } from "./tool-calls"
import { createRunToolExposure } from "../chat/tool-exposure"
import { createWorkingMemoryLoader } from "../chat/working-memory"
import { toolJobRunId } from "../tools/jobs/service"
import { materializeToolResult } from "../chat/tool-result-files"
import { boundedResultText, resultContextBudget } from "../tools/result-context"
import { assertRequestBudget, boundModelToolMessages, responseReserve } from "../chat/request-budget"
import { contextSafetyMargin } from "../chat/context-budget"
import { fetchModelContextWindow } from "../integrations/llm"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { expandToolArguments } from "../tools/argument-paths"
import { prepareSystemContext, selectSystemContext } from "../chat/system-context"
import { loadSettings } from "../core/settings"

export type ToolLoopChunk =
	| { kind: "token"; text: string }
	| { kind: "tool-call"; name: string; args: string }
	| { kind: "tool-result"; name: string; result: string }
	| { kind: "done"; result: string }

export interface StreamWithToolsOptions {
	/** Data-only prompts neither advertise nor execute tools. Defaults to true. */
	useTools?: boolean
	contextWindow?: number
	maxTokens?: number
	systemPrompt?: string
	temperature?: number
	signal?: AbortSignal
	toolCtx?: ToolContext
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

/** Context and physical-tool callbacks for the native model/tool loop. */
export async function* streamWithTools(
	client: ModelClient,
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
	const workspace = opts?.workspace ?? defaultWorkspace()
	const playbookId = opts?.playbookId
	const playbookCwdResolver = opts?.playbookCwdResolver
	const playbookCwd = playbookId
		? (opts?.playbookCwd ?? playbookCwdResolver?.(playbookId) ?? resolvePlaybookCwd(playbookId))
		: undefined
	const settings = await loadSettings()
	const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
		{ role: "system", content: "" },
		{ role: "user", content: userContent },
	]
	const loadWorkingMemory = createWorkingMemoryLoader(opts?.toolCtx?.sessionId, opts?.toolPermissionScope)

	let releaseInference: (() => void) | undefined
	const prepare = async (msgs: OpenAI.Chat.ChatCompletionMessageParam[]) => {
		const tools = opts?.useTools === false ? [] : toolExposure.visibleTools()
		const requestMessages = [...msgs]
		const frame = await prepareSystemContext({
			kind: "tool",
			settings,
			workspace,
			toolsEnabled: opts?.useTools !== false,
			exposure: toolExposure,
			lease: mcpLease,
			signal: opts?.signal,
			additionalSystemPrompt: opts?.systemPrompt,
			playbookId,
			playbookCwd,
			workingMemory: await loadWorkingMemory(resultBudget),
		})
		requestMessages[0] = { role: "system", content: frame.render() }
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
		const projected = (
			await selectSystemContext(
				frame,
				bounded,
				{
					tokenLimit: contextWindow - contextSafetyMargin(contextWindow) - reserved,
					tools,
				},
				{ retrieveMemories: false },
				opts?.signal,
			)
		).messages
		assertRequestBudget(projected, tools ?? [], contextWindow, reserved)
		releaseInference = isInnerProfile(opts?.toolPermissionScope?.profile) ? trackSubconciousInference() : undefined
		return { request: { messages: projected, tools } }
	}

	const invocation = opts?.toolCtx?.invocation
	const runId = invocation?.owner.runId ?? toolJobRunId()
	const run = async (name: string, args: Record<string, unknown>, callId?: string) => {
		if (opts?.useTools === false) throw new Error("Tools are disabled for this prompt")
		try {
			if (playbookCwd && valueUsesPlaybookCwd(args)) await ensurePlaybookWorkspace(playbookCwd)
			const resolved = expandToolArguments(name, args, {
				workspace,
				playbookId,
				playbookCwd,
				playbookCwdResolver,
			})
			const localCallId = callId ?? toolJobRunId()
			const result = await toolExposure.dispatch!(
				name,
				resolved,
				invocation ? `${invocation.callId}/${localCallId}` : localCallId,
				{
					...invocation?.owner,
					runId,
					sessionId: opts?.toolCtx?.sessionId,
					workspace,
					maxContextBytes: resultBudget,
				},
			)
			const text =
				typeof result !== "string" && !result.ok
					? `Error: ${toolResultToText(result)}`
					: toolResultToText(result)
			const resultId = typeof result === "string" ? undefined : result.resultId
			const observations =
				typeof result === "string" || !result.ok ? [] : await toolMediaMessages(result.attachments ?? [])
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

	const agent = nativeAgent(
		client,
		{
			messages,
			request: {
				model,
				contextWindow,
				maxTokens: opts?.maxTokens,
				temperature: opts?.temperature,
				reasoningEffort: opts?.reasoningEffort,
			},
			maxRounds: opts?.maxToolRounds,
			resultLimitTemplate: llmString("tool_results.omitted_too_large", { size: "{{size}}", limit: "{{limit}}" }),
		},
		{ signal: opts?.signal, loopGuard: opts?.loopGuard, ...opts?.loopProtection },
		async (event) => {
			switch (event.type) {
				case "prepare":
					return prepare(event.messages)
				case "call-ids": {
					releaseInference?.()
					releaseInference = undefined
					return { calls: toolCallIds(event.calls) }
				}
				case "turn":
					toolExposure.completeStep?.(event.calls.map((call) => call.name))
					return {}
				case "tool":
					try {
						return { result: await run(event.call.name, event.args, event.call.id) }
					} catch (error) {
						return { error: errorMessage(error) }
					}
				default:
					throw new Error("Unknown native agent callback")
			}
		},
	)

	try {
		let next = await agent.next()
		while (!next.done) {
			const event = next.value
			if (event.kind === "content") {
				yield { kind: "token", text: event.text }
			} else if (event.kind === "tool-start") {
				yield { kind: "tool-call", name: event.call.name, args: event.call.arguments }
			} else if (event.kind === "tool-result") {
				const result = typeof event.message.content === "string" ? event.message.content : ""
				yield { kind: "tool-result", name: event.call.name, result }
			}
			next = await agent.next()
		}
		const result = next.value
		if (result.stoppedReason === "max_rounds") {
			throw new Error(llmString("tool_errors.tool_loop.max_rounds", { max_rounds: result.rounds }))
		}
		yield { kind: "done", result: result.content }
	} finally {
		await agent.return(undefined as never)
		releaseInference?.()
	}
}
