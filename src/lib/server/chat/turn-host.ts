import type OpenAI from "openai"
import type { TurnEvent } from "../llm/native-request"
import {
	emitChatActivity,
	emitRunContextUsage,
	emitRunText,
	beginRunAttempt,
	retryRunAttempt,
	type ChatRun,
} from "./run-state"
import { saveContextSnapshot } from "./context-snapshot"
import { chatsDirectory } from "./file-store"
import type { ChatModelRequest, ContextTemplateSource } from "@clara/shared"
import { trackSubconciousInference } from "../integrations/subconcious-activity"
import type { MemoryOmission } from "./related-memories"

export interface TurnHostInput {
	run: ChatRun
	signal: AbortSignal
	innerVoice?: boolean
	subconsciousModel?: boolean
	template?: ContextTemplateSource
	memoryOmissions?: MemoryOmission[]
	requestIndex: number
}

/** Data publication stays with the live run owner until its M3.5 handoff. */
export function publishTurnEvent(run: ChatRun, event: TurnEvent): void {
	if (event.kind === "activity") emitChatActivity(run, event.name, event.data)
	else if (event.kind === "text") emitRunText(run, event.text)
	else emitRunContextUsage(run, event.usage)
}

export function assistantTurnHost(input: TurnHostInput) {
	input.signal.throwIfAborted()
	const checkpoint = beginRunAttempt(input.run)
	let attempt = 0
	const release = input.innerVoice || input.subconsciousModel ? trackSubconciousInference() : undefined
	return {
		release,
		options: {
			signal: input.signal,
			onRequest: (request: OpenAI.Chat.ChatCompletionCreateParamsStreaming, checkOnly = false) => {
				if (attempt > 0 && input.run.steeringQueue.length) return { superseded: true }
				if (!checkOnly && input.run.sessionId)
					saveContextSnapshot(chatsDirectory(input.run.userId), input.run.sessionId, {
						template: input.template,
						memoryOmissions: input.memoryOmissions,
						source: "sent",
						capturedAt: Date.now(),
						runId: input.run.id,
						requestIndex: input.requestIndex,
						request: JSON.parse(JSON.stringify(request)) as ChatModelRequest,
					})
			},
			onLoopDetected: () => {
				attempt++
				retryRunAttempt(input.run, checkpoint, attempt)
				input.signal.throwIfAborted()
				if (input.run.steeringQueue.length) return { superseded: true }
			},
		},
	}
}
