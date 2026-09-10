import type OpenAI from "openai"
import {
	errorMessage,
	formatToolCallTrace,
	formatToolResultTrace,
	shouldShowToolStreamTrace,
	type ToolCallPart,
	type ToolResultPart,
} from "@clara/shared"
import { expandPaths } from "../core/workspace"
import { materializeToolResult } from "./tool-result-files"
import { emitChatActivity, type ChatRun } from "./run-state"
import type { ToolExposure } from "./tool-exposure"

export interface ExecuteToolCallsInput {
	run: ChatRun
	requestIndex: number
	toolCalls: OpenAI.Chat.ChatCompletionChunk.Choice.Delta.ToolCall[]
	workspace: string
	toolExposure: ToolExposure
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
		const discovery = input.toolExposure.isDiscoveryTool(name)
		try {
			expandedArgs = expandPaths(JSON.parse(rawArguments), input.workspace) as Record<string, unknown>
			emitChatActivity(input.run, "tool.call.started", {
				requestIndex: input.requestIndex,
				toolCallId: toolCall.id,
				name,
				rawArguments,
				arguments: expandedArgs,
			})
			if (discovery) {
				emitChatActivity(input.run, "capability.discovery.started", discoveryActivity(name, expandedArgs))
			}
			if (showTrace) input.onTrace?.(formatToolCallTrace(name, expandedArgs))
			startedEmitted = true
			result = await input.toolExposure.execute(name, expandedArgs)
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

		const error = result.startsWith("Error: ") ? result.slice("Error: ".length) : undefined
		try {
			result = (
				await materializeToolResult({
					sessionId: input.run.sessionId || undefined,
					messageId: input.run.assistantMessageId || undefined,
					toolCallId: toolCall.id!,
					result,
				})
			).contextResult
		} catch {
			// The tool may already have changed external state. Preserve its exact
			// result inline so a storage problem cannot turn success into a rerun.
		}

		emitChatActivity(input.run, "tool.call.finished", {
			requestIndex: input.requestIndex,
			toolCallId: toolCall.id,
			name,
			result,
			error,
		})
		if (discovery) {
			emitChatActivity(input.run, "capability.discovery.finished", {
				...discoveryActivity(name, expandedArgs),
				error,
			})
		}
		input.onPart?.({
			type: "tool_result",
			id: toolCall.id!,
			name,
			result,
			...(error ? { isError: true } : {}),
		})
		if (showTrace) input.onTrace?.(formatToolResultTrace(name, result))
		messages.push({ role: "tool", tool_call_id: toolCall.id!, content: result })
	}
	return messages
}

function discoveryActivity(name: string, args: Record<string, unknown>): Record<string, unknown> {
	return {
		name,
		...(typeof args.parent === "string" ? { parent: args.parent } : {}),
		...(typeof args.tool === "string" ? { tool: args.tool } : {}),
	}
}
