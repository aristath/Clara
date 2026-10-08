import type OpenAI from "openai"
import {
	errorMessage,
	formatToolCallTrace,
	formatToolResultTrace,
	shouldShowToolStreamTrace,
	type ToolCallPart,
	type ImagePart,
	type AudioPart,
	imagePartFromAsset,
	type ToolResultPart,
} from "@clara/shared"
import { getAsset } from "./assets"
import { toolResultToText } from "../tools/types"
import { expandPaths } from "../core/workspace"
import { materializeToolResult } from "./tool-result-files"
import { emitChatActivity, type ChatRun } from "./run-state"
import type { ToolExposure } from "./tool-exposure"
import type { JobOwner } from "../tools/jobs/store"
import { parseToolCallArguments } from "../llm/tool-call-history"

export interface ExecuteToolCallsInput {
	run: ChatRun
	requestIndex: number
	toolCalls: OpenAI.Chat.ChatCompletionChunk.Choice.Delta.ToolCall[]
	workspace: string
	toolExposure: ToolExposure
	continuation?: JobOwner["continuation"]
	/** Exact execution-order part, emitted immediately before its visible trace. */
	onParts?: (parts: (ToolCallPart | ToolResultPart | ImagePart | AudioPart)[]) => void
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
		input.onParts?.([{ type: "tool_call", id: toolCall.id!, name, args: rawArguments }])
		let expandedArgs: Record<string, unknown> = {}
		let result: string
		const attachments: (ImagePart | AudioPart)[] = []
		let startedEmitted = false
		const discovery = input.toolExposure.isDiscoveryTool(name)
		try {
			expandedArgs = expandPaths(parseToolCallArguments(rawArguments), input.workspace)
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
			const output =
				input.toolExposure.dispatch && input.run.id
					? await input.toolExposure.dispatch(name, expandedArgs, toolCall.id!, {
							runId: input.run.id,
							sessionId: input.run.sessionId || undefined,
							messageId: input.run.assistantMessageId || undefined,
							workspace: input.workspace,
							continuation: input.continuation,
						})
					: await input.toolExposure.execute(name, expandedArgs)
			result = toolResultToText(output)
			if (typeof output !== "string" && !output.ok) result = `Error: ${result}`
			if (typeof output !== "string" && output.ok) {
				for (const ref of output.attachments ?? []) {
					try {
						const asset = getAsset(ref.assetId)
						if (!asset || (!asset.mimeType.startsWith("image/") && !asset.mimeType.startsWith("audio/")))
							throw new Error("Attachment asset unavailable")
						if (!attachments.some((part) => part.assetId === asset.id))
							attachments.push(
								asset.mimeType.startsWith("audio/")
									? {
											type: "audio",
											assetId: asset.id,
											filename: asset.filename,
											mimeType: asset.mimeType,
											url: asset.url,
											sizeBytes: asset.sizeBytes,
											transcript: ref.transcript,
											source: "tool",
										}
									: { ...imagePartFromAsset(asset, { source: "tool" }), alt: ref.alt },
							)
					} catch {
						// The generation job already succeeded. A metadata lookup failure must
						// not report the tool as failed and encourage duplicate generation.
						result += `\nAttachment ${ref.assetId} was saved, but its chat attachment is unavailable. Do not generate a duplicate automatically.`
					}
				}
			}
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
		input.onParts?.([
			{
				type: "tool_result",
				id: toolCall.id!,
				name,
				result,
				...(error ? { isError: true } : {}),
			},
			...attachments,
		])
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
