import type OpenAI from "openai"
import { errorMessage, formatLocalDateTime, isAbortError, shouldShowToolStreamTrace, type RunMode } from "@clara/shared"
import { defaultWorkspace, ensureTaskWorkspace, expandPaths, resolveTaskCwd, valueUsesTaskCwd } from "../core/workspace"
import { callMCPTool, toOpenAITools, type MCPClientHandle } from "../integrations/mcp"
import { extractXmlToolCalls, stripXmlToolCalls } from "./xml-tool-calls"
import { runModeInstruction } from "./run-mode"
import { llmString } from "./strings"
import { callBuiltinTool, getBuiltinToolDefinitions, type ToolContext } from "../tools/registry"
import { assertToolAllowed, filterToolsForProfile, type ToolPermissionScope } from "../tools/permissions"
import { streamLoopProtectedChatCompletion, type LoopProtectedChatOptions } from "./loop-protected-chat"

export type ToolLoopChunk =
	| { kind: "token"; text: string }
	| { kind: "tool-call"; name: string; args: string }
	| { kind: "tool-result"; name: string; result: string }
	| { kind: "done"; result: string }

export type ToolLoopLogFn = (type: string, label: string | undefined, payload: string) => void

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
	const datePrefix = llmString("system.date_prefix", { datetime: formatLocalDateTime() })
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

	const maxToolRounds = Math.max(1, Math.min(100, Math.floor(opts?.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS)))
	let toolRounds = 0

	while (true) {
		let content = ""
		const toolCalls: Record<number, { id: string; name: string; arguments: string }> = {}

		const stream = streamLoopProtectedChatCompletion(
			client,
			{
				model,
				messages,
				tools: allTools.length > 0 ? allTools : undefined,
				temperature: opts?.temperature,
				stream: true as const,
			},
			{
				signal: opts?.signal,
				loopGuard: opts?.loopGuard,
				...opts?.loopProtection,
				onLoopDetected: async (event) => {
					for (const key of Object.keys(toolCalls)) delete toolCalls[Number(key)]
					await opts?.loopProtection?.onLoopDetected?.(event)
				},
			},
		)

		let streamError: unknown = null
		try {
			for await (const chunk of stream) {
				const delta = chunk.choices[0]?.delta
				if (!delta) continue
				if (delta.content) {
					content += delta.content
					yield { kind: "token", text: delta.content }
				}
				if (delta.tool_calls) {
					for (const tc of delta.tool_calls) {
						if (!toolCalls[tc.index]) toolCalls[tc.index] = { id: "", name: "", arguments: "" }
						if (tc.id) toolCalls[tc.index].id = tc.id
						if (tc.function?.name) toolCalls[tc.index].name += tc.function.name
						if (tc.function?.arguments) toolCalls[tc.index].arguments += tc.function.arguments
					}
				}
			}
		} catch (err: unknown) {
			if (isAbortError(err)) throw err
			streamError = err
		}

		const callList = Object.values(toolCalls)
		// Recover XML-dialect tool calls the backend could not parse natively —
		// from streamed content, or from a backend parse error whose message
		// carries the raw <tool_call> text.
		if (callList.length === 0) {
			const recoverySource = content.includes("<tool_call>")
				? content
				: streamError
					? errorMessage(streamError)
					: ""
			if (recoverySource.includes("<tool_call>")) {
				const xmlCalls = extractXmlToolCalls(recoverySource)
				if (xmlCalls.length > 0) {
					if (content.includes("<tool_call>")) content = stripXmlToolCalls(content)
					callList.push(...xmlCalls)
				}
			}
		}
		// eslint-disable-next-line @typescript-eslint/only-throw-error -- rethrows the exact value caught from the stream (typed unknown); wrapping it would change the error identity callers depend on
		if (streamError && callList.length === 0) throw streamError
		if (callList.length === 0) {
			opts?.logFn?.("llm_response", undefined, content)
			yield { kind: "done", result: content }
			return
		}
		toolRounds++
		if (toolRounds > maxToolRounds) {
			throw new Error(llmString("tool_errors.tool_loop.max_rounds", { max_rounds: maxToolRounds }))
		}

		messages.push({
			role: "assistant",
			content: content || null,
			tool_calls: callList.map((tc) => ({
				id: tc.id,
				type: "function" as const,
				function: { name: tc.name, arguments: tc.arguments },
			})),
		})

		for (const tc of callList) {
			const showTrace = shouldShowToolStreamTrace(tc.name)
			let resolvedArgs: Record<string, unknown> = {}
			let argError: string | null = null
			let argParseError = false
			try {
				const args: unknown = JSON.parse(tc.arguments || "{}")
				try {
					if (taskCwd && valueUsesTaskCwd(args)) await ensureTaskWorkspace(taskCwd)
					resolvedArgs = expandPaths(args, { workspace, taskId, taskCwd, taskCwdResolver }) as Record<
						string,
						unknown
					>
				} catch (err: unknown) {
					argError = errorMessage(err)
				}
			} catch (err: unknown) {
				argError = errorMessage(err)
				argParseError = true
			}
			const rawArgs = argError
				? argParseError
					? llmString("tool_errors.tool_loop.raw_json_parse_failed", {
							error: argError,
							arguments: tc.arguments,
						})
					: JSON.stringify({ rawArguments: tc.arguments, error: argError }, null, 2)
				: JSON.stringify(resolvedArgs, null, 2)
			if (showTrace) yield { kind: "tool-call", name: tc.name, args: rawArgs }
			opts?.logFn?.("tool_call", tc.name, rawArgs)

			let toolResult: string
			try {
				if (argError) throw new Error(argError)
				assertToolAllowed(opts?.toolPermissionScope, tc.name)
				toolResult =
					(await callBuiltinTool(tc.name, resolvedArgs, opts?.toolCtx)) ??
					(await callMCPTool(mcpHandles, tc.name, resolvedArgs))
			} catch (err: unknown) {
				toolResult = llmString("tool_results.execution_error", { tool_name: tc.name, error: errorMessage(err) })
			}
			if (showTrace) yield { kind: "tool-result", name: tc.name, result: toolResult }
			opts?.logFn?.("tool_result", tc.name, toolResult)
			messages.push({ role: "tool", tool_call_id: tc.id, content: toolResult })
		}
	}
}
