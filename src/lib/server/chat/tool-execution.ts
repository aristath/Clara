import type OpenAI from "openai"
import {
	errorMessage,
	type ToolCallPart,
	type ImagePart,
	type AudioPart,
	type VideoPart,
	imagePartFromAsset,
	type ToolResultPart,
} from "@clara/shared"
import { getAsset } from "./assets"
import { toolResultToText } from "../tools/types"
import { expandToolArguments } from "../tools/argument-paths"
import { materializeToolResult } from "./tool-result-files"
import { emitChatActivity, type ChatRun } from "./run-state"
import type { ToolExposure } from "./tool-exposure"
import type { JobOwner } from "../tools/jobs/store"
import { boundedResultText } from "../tools/result-context"
import { toolMediaMessages } from "./messages"
import { SPEECH_RECIPE_MIME, isSpeechSettings } from "@clara/shared/speech"

export interface ExecuteToolCallsInput {
	run: ChatRun
	requestIndex: number
	toolCalls: OpenAI.Chat.ChatCompletionChunk.Choice.Delta.ToolCall[]
	workspace: string
	toolExposure: ToolExposure
	continuation?: JobOwner["continuation"]
	maxContextBytes?: number
	acceptedJobIds?: string[]
	/** Canonical parts emitted in execution order. */
	onParts?: (parts: (ToolCallPart | ToolResultPart | ImagePart | AudioPart | VideoPart)[]) => unknown
}

export async function executeToolCalls(
	input: ExecuteToolCallsInput,
): Promise<OpenAI.Chat.ChatCompletionMessageParam[]> {
	const messages: OpenAI.Chat.ChatCompletionMessageParam[] = []
	const media: (ImagePart | VideoPart)[] = []
	for (const toolCall of input.toolCalls) {
		const name = toolCall.function!.name!
		const rawArguments = toolCall.function?.arguments ?? "{}"
		await input.onParts?.([{ type: "tool_call", id: toolCall.id!, name, args: rawArguments }])
		let expandedArgs: Record<string, unknown> = {}
		let result: string
		let resultId: string | undefined
		let resultUpdatedAt: number | undefined
		const attachments: (ImagePart | AudioPart | VideoPart)[] = []
		let startedEmitted = false
		const discovery = input.toolExposure.isDiscoveryTool(name)
		try {
			const parsed: unknown = JSON.parse(rawArguments)
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
				throw new Error("Tool arguments must be a JSON object")
			expandedArgs = expandToolArguments(name, parsed as Record<string, unknown>, input.workspace)
			await emitChatActivity(input.run, "tool.call.started", {
				requestIndex: input.requestIndex,
				toolCallId: toolCall.id,
				name,
				rawArguments,
				arguments: expandedArgs,
			})
			if (discovery) {
				await emitChatActivity(input.run, "capability.discovery.started", discoveryActivity(name, expandedArgs))
			}
			startedEmitted = true
			const output =
				input.toolExposure.dispatch && input.run.id
					? await input.toolExposure.dispatch(name, expandedArgs, toolCall.id!, {
							runId: input.run.id,
							sessionId: input.run.sessionId || undefined,
							messageId: input.run.assistantMessageId || undefined,
							workspace: input.workspace,
							maxContextBytes: input.maxContextBytes,
							continuation: input.continuation,
							...(input.acceptedJobIds?.length ? { recoveryJobIds: input.acceptedJobIds } : {}),
						})
					: await input.toolExposure.execute(name, expandedArgs)
			result = toolResultToText(output)
			if (typeof output !== "string") {
				resultId = output.resultId
				resultUpdatedAt = output.resultUpdatedAt
			}
			if (typeof output !== "string" && !output.ok) result = `Error: ${result}`
			// Partial outcomes may retain useful artifacts, such as a saved speech
			// recipe after playback fails. Deliver them without hiding the failure.
			if (typeof output !== "string") {
				for (const ref of output.attachments ?? []) {
					if (isSpeechSettings(ref.speech)) {
						if (!attachments.some((part) => part.assetId === ref.assetId))
							attachments.push({
								type: "audio",
								assetId: ref.assetId,
								filename: "Speech",
								mimeType: SPEECH_RECIPE_MIME,
								speech: ref.speech,
								transcript: ref.transcript,
								source: "tool",
							})
						continue
					}
					try {
						const asset = getAsset(ref.assetId)
						if (
							!asset ||
							(!asset.mimeType.startsWith("image/") &&
								!asset.mimeType.startsWith("audio/") &&
								!asset.mimeType.startsWith("video/"))
						)
							throw new Error("Attachment asset unavailable")
						if (!attachments.some((part) => part.assetId === asset.id))
							attachments.push(
								asset.mimeType.startsWith("audio/")
									? {
											type: "audio",
											assetId: asset.id,
											filename: ref.filename ?? asset.filename,
											mimeType: asset.mimeType,
											url: asset.url,
											sizeBytes: asset.sizeBytes,
											transcript: ref.transcript,
											source: "tool",
										}
									: {
											...imagePartFromAsset(asset, { source: "tool" }),
											filename: ref.filename ?? asset.filename,
											type: asset.mimeType.startsWith("video/") ? "video" : "image",
											alt: ref.alt,
										},
							)
					} catch {
						// An attachment lookup must not change the action's outcome or
						// encourage duplicate generation of an already saved artifact.
						result += `\nAttachment ${ref.assetId} was saved, but its chat attachment is unavailable. Do not generate a duplicate automatically.`
					}
				}
			}
		} catch (err: unknown) {
			const message = errorMessage(err)
			result = `Error: ${message}`
			if (!startedEmitted) {
				await emitChatActivity(input.run, "tool.call.started", {
					requestIndex: input.requestIndex,
					toolCallId: toolCall.id,
					name,
					rawArguments,
					arguments: expandedArgs,
					error: message,
				})
			}
		}

		const archiveResult = result
		const error = result.startsWith("Error: ") ? result.slice("Error: ".length) : undefined
		try {
			result = materializeToolResult({
				sessionId: input.run.sessionId || undefined,
				messageId: input.run.assistantMessageId || undefined,
				toolCallId: toolCall.id!,
				result,
				...(resultId ? { resultId } : {}),
				...(resultUpdatedAt !== undefined ? { resultUpdatedAt } : {}),
				...(input.maxContextBytes ? { maxContextBytes: input.maxContextBytes } : {}),
			}).contextResult
		} catch {
			result = boundedResultText(result, resultId, input.maxContextBytes)
		}

		await emitChatActivity(input.run, "tool.call.finished", {
			requestIndex: input.requestIndex,
			toolCallId: toolCall.id,
			name,
			result,
			error,
		})
		if (discovery) {
			await emitChatActivity(input.run, "capability.discovery.finished", {
				...discoveryActivity(name, expandedArgs),
				error,
			})
		}
		const published = await input.onParts?.([
			{
				type: "tool_result",
				id: toolCall.id!,
				name,
				result: archiveResult,
				...(error ? { isError: true } : {}),
			},
			...attachments,
		])
		if (published === true && input.run.id)
			await input.toolExposure.acknowledge?.(name, toolCall.id!, {
				runId: input.run.id,
				sessionId: input.run.sessionId || undefined,
				messageId: input.run.assistantMessageId || undefined,
				workspace: input.workspace,
			})
		messages.push({ role: "tool", tool_call_id: toolCall.id!, content: result })
		media.push(
			...attachments.filter(
				(part): part is ImagePart | VideoPart => part.type === "image" || part.type === "video",
			),
		)
	}
	messages.push(...(await toolMediaMessages(media)))
	return messages
}

function discoveryActivity(name: string, args: Record<string, unknown>): Record<string, unknown> {
	return {
		name,
		...(typeof args.group === "string" ? { group: args.group } : {}),
	}
}
