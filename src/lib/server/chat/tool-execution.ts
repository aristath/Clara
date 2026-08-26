import type OpenAI from "openai"
import {
	errorMessage,
	formatToolCallTrace,
	formatToolResultTrace,
	shouldShowToolStreamTrace,
	type ToolCallPart,
	type ToolResultPart,
} from "@clara/shared"
import { callMCPTool, type MCPClientHandle } from "../integrations/mcp"
import { expandPaths } from "../core/workspace"
import { callBuiltinTool, type ToolContext } from "../tools/registry"
import { assertToolAllowed, type ToolPermissionScope } from "../tools/permissions"
import { limitToolResultText } from "../tools/output-limit"
import { emitChatActivity, type ChatRun } from "./run-state"

export interface ExecuteToolCallsInput {
	run: ChatRun
	requestIndex: number
	toolCalls: OpenAI.Chat.ChatCompletionChunk.Choice.Delta.ToolCall[]
	workspace: string
	toolContext: ToolContext
	toolPermissionScope: ToolPermissionScope
	mcpHandles: MCPClientHandle[]
	/** Exact execution-order part, emitted immediately before its visible trace. */
	onPart?: (part: ToolCallPart | ToolResultPart) => void
	onTrace?: (chunk: string) => void
}

export async function executeToolCalls(
	input: ExecuteToolCallsInput,
): Promise<OpenAI.Chat.ChatCompletionToolMessageParam[]> {
	const messages: OpenAI.Chat.ChatCompletionToolMessageParam[] = []
	for (const toolCall of input.toolCalls) {
		const name = toolCall.function!.name!
		const showTrace = shouldShowToolStreamTrace(name)
		const rawArguments = toolCall.function?.arguments ?? "{}"
		input.onPart?.({ type: "tool_call", id: toolCall.id!, name, args: rawArguments })
		let expandedArgs: Record<string, unknown> = {}
		let result: string
		let startedEmitted = false
		try {
			expandedArgs = expandPaths(JSON.parse(rawArguments), input.workspace) as Record<string, unknown>
			assertToolAllowed(input.toolPermissionScope, name)
			emitChatActivity(input.run, "tool.call.started", {
				requestIndex: input.requestIndex,
				toolCallId: toolCall.id,
				name,
				rawArguments,
				arguments: expandedArgs,
			})
			if (showTrace) input.onTrace?.(formatToolCallTrace(name, expandedArgs))
			startedEmitted = true
			result =
				(await callBuiltinTool(name, expandedArgs, input.toolContext)) ??
				(await callMCPTool(input.mcpHandles, name, expandedArgs))
		} catch (err: unknown) {
			const message = errorMessage(err)
			result = `Error: ${message}`
			if (!startedEmitted) {
				emitChatActivity(input.run, "tool.call.started", {
					requestIndex: input.requestIndex,
					toolCallId: toolCall.id,
					name,
					rawArguments,
					arguments: expandedArgs,
					error: message,
				})
				if (showTrace) input.onTrace?.(formatToolCallTrace(name, { rawArguments, error: message }))
			}
		}

		result = limitToolResultText(result)

		emitChatActivity(input.run, "tool.call.finished", {
			requestIndex: input.requestIndex,
			toolCallId: toolCall.id,
			name,
			result,
			error: result.startsWith("Error: ") ? result.slice("Error: ".length) : undefined,
		})
		input.onPart?.({
			type: "tool_result",
			id: toolCall.id!,
			name,
			result,
			...(result.startsWith("Error: ") ? { isError: true } : {}),
		})
		if (showTrace) input.onTrace?.(formatToolResultTrace(name, result))
		messages.push({ role: "tool", tool_call_id: toolCall.id!, content: result })
	}
	return messages
}
