import type OpenAI from "openai"
import type { ChatContextSnapshot, ChatModelRequest } from "@clara/shared"
import { prepareChatExecutionContext } from "./context"
import { buildModelRequest } from "./model-request"
import { normalizeChatRequest } from "../llm/loop-protected-chat"
import { selectSystemContext } from "./system-context"
import { contextSafetyMargin, resolvePlanningContextWindow } from "./context-budget"
import { boundModelToolMessages, responseReserve } from "./request-budget"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { resultContextBudget } from "../tools/result-context"

/** Read-only assembly. Run-specific steers/retries/checkpoints belong to the captured sent request. */
export async function previewChatContext(
	sessionId: string,
	signal: AbortSignal,
	agentId?: string,
	temperature?: number,
): Promise<ChatContextSnapshot> {
	const context = await prepareChatExecutionContext({ sessionId, messages: [], agentId, temperature, signal })
	try {
		const window = resolvePlanningContextWindow(context.settings.contextSize, context.modelContextWindow)
		const tools = context.toolExposure.visibleTools()
		const history = boundModelToolMessages(
			context.cleanMessages,
			getToolJobStore(),
			sessionId,
			resultContextBudget(window),
		)
		const combined: OpenAI.Chat.ChatCompletionMessageParam[] = [...context.systemMessages, ...history]
		const selected = await selectSystemContext(context.contextFrame, combined, {
			tools,
			recollections: context.recollections,
			tokenLimit: window - contextSafetyMargin(window) - responseReserve(window),
		})
		const request = normalizeChatRequest(
			buildModelRequest({
				model: context.settings.defaultModel,
				messages: selected.messages,
				tools,
				temperature: context.effectiveTemperature,
				reasoningEffort: context.effectiveReasoningEffort,
				contextWindow: window,
			}),
		)
		return {
			template: context.contextFrame.template,
			memoryOmissions: selected.memoryOmissions,
			source: "preview",
			capturedAt: Date.now(),
			request: JSON.parse(JSON.stringify(request)) as ChatModelRequest,
		}
	} finally {
		await context.mcpLease.release()
	}
}
