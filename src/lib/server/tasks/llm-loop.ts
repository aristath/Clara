import type OpenAI from "openai"
import { runModeInstruction, type RunMode } from "$lib/run-mode"
import { callMCPTool, toOpenAITools, type MCPClientHandle } from "../integrations/mcp"
import { callBuiltinTool, getBuiltinToolDefinitions, type ToolContext } from "../tools/registry"
import { expandPaths, WORKSPACE_DIR } from "../core/workspace"
import { extractXmlToolCalls, stripXmlToolCalls } from "../llm/xml-tool-calls"
import type { StepLogFn } from "./logs"
import { isToolCacheable } from "./tool-cache"
import { errorMessage } from "$lib/errors"

export type LLMChunk =
	| { kind: "token";       text: string }
	| { kind: "tool-call";   name: string; args: string }
	| { kind: "tool-result"; name: string; result: string }
	| { kind: "done";        result: string }

export interface StreamWithToolsOptions {
	systemPrompt?: string
	temperature?: number
	signal?: AbortSignal
	toolCtx?: ToolContext
	logFn?: StepLogFn
	workspace?: string
	runMode?: RunMode
	maxToolRounds?: number
}

const DEFAULT_MAX_TOOL_ROUNDS = 40

export async function* streamWithTools(
	client: OpenAI,
	model: string,
	userContent: string,
	mcpHandles: MCPClientHandle[],
	opts?: StreamWithToolsOptions,
): AsyncGenerator<LLMChunk> {
	const allTools = [...getBuiltinToolDefinitions(opts?.toolCtx), ...toOpenAITools(mcpHandles)]
	const workspace = opts?.workspace ?? WORKSPACE_DIR
	const datePrefix = `Today's date and time is ${new Date().toISOString()}.`
	const workspaceNote = `Your workspace is ${workspace}. Use the prefix @/ in path arguments to refer to it (e.g. @/raw/notes.md). Use ~/ for the home directory.`
	const baseSystem = `${datePrefix}\n${workspaceNote}\n${runModeInstruction(opts?.runMode ?? "balanced")}`
	const systemPrompt = opts?.systemPrompt ? `${baseSystem}\n\n${opts.systemPrompt}` : baseSystem
	const messages: OpenAI.Chat.ChatCompletionMessageParam[] = [
		{ role: "system" as const, content: systemPrompt },
		{ role: "user", content: userContent },
	]

	const toolResultCache = new Map<string, string>()
	const maxToolRounds = Math.max(1, Math.min(100, Math.floor(opts?.maxToolRounds ?? DEFAULT_MAX_TOOL_ROUNDS)))
	let toolRounds = 0

	while (true) {
		const stream = await client.chat.completions.create({
			model,
			messages,
			tools: allTools.length > 0 ? allTools : undefined,
			temperature: opts?.temperature,
			stream: true,
		}, { signal: opts?.signal })

		let content = ""
		const toolCalls: Record<number, { id: string; name: string; arguments: string }> = {}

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
					if (tc.id)                    toolCalls[tc.index].id        = tc.id
					if (tc.function?.name)        toolCalls[tc.index].name     += tc.function.name
					if (tc.function?.arguments)   toolCalls[tc.index].arguments += tc.function.arguments
				}
			}
		}

		const callList = Object.values(toolCalls)
		if (callList.length === 0 && content.includes("<tool_call>")) {
			const xmlCalls = extractXmlToolCalls(content)
			if (xmlCalls.length > 0) {
				content = stripXmlToolCalls(content)
				callList.push(...xmlCalls)
			}
		}
		if (callList.length === 0) {
			opts?.logFn?.("llm_response", undefined, content)
			yield { kind: "done", result: content }
			return
		}
		toolRounds++
		if (toolRounds > maxToolRounds) {
			throw new Error(`LLM tool loop exceeded ${maxToolRounds} rounds without producing a final answer`)
		}

		messages.push({
			role: "assistant",
			content: content || null,
			tool_calls: callList.map((tc) => ({
				id: tc.id,
				type: "function" as const,
				function: { name: tc.name, arguments: tc.arguments },
			})),
		} as OpenAI.Chat.ChatCompletionMessageParam)

		for (const tc of callList) {
			let args: Record<string, unknown> = {}
			let argParseError: string | null = null
			try { args = JSON.parse(tc.arguments || "{}") } catch (err: unknown) { argParseError = errorMessage(err) }
			const resolvedArgs = expandPaths(args, workspace)
			const rawArgs = argParseError
				? `[raw - JSON parse failed: ${argParseError}]\n${tc.arguments}`
				: JSON.stringify(resolvedArgs, null, 2)
			yield { kind: "tool-call", name: tc.name, args: rawArgs }
			opts?.logFn?.("tool_call", tc.name, rawArgs)

			const cacheable = isToolCacheable(tc.name)
			const cacheKey = `${tc.name}\0${JSON.stringify(resolvedArgs)}`
			let toolResult: string
			const cached = cacheable ? toolResultCache.get(cacheKey) : undefined
			if (cached !== undefined) {
				toolResult = cached
				yield { kind: "tool-result", name: tc.name, result: `[deduplicated]\n${toolResult}` }
			} else {
				try {
					toolResult = (await callBuiltinTool(tc.name, resolvedArgs, opts?.toolCtx)) ?? (await callMCPTool(mcpHandles, tc.name, resolvedArgs))
				} catch (err: unknown) {
					toolResult = `Error running tool "${tc.name}": ${errorMessage(err)}`
				}
				if (cacheable) toolResultCache.set(cacheKey, toolResult)
				yield { kind: "tool-result", name: tc.name, result: toolResult }
			}
			opts?.logFn?.("tool_result", tc.name, toolResult)
			messages.push({ role: "tool", tool_call_id: tc.id, content: toolResult })
		}
	}
}
