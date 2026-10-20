import type OpenAI from "openai"
import type { ChatContextSnapshot, ChatModelRequest } from "@clara/shared"
import { prepareChatExecutionContext } from "./context"
import { buildModelRequest } from "./model-request"
import { normalizeChatRequest } from "../llm/loop-protected-chat"
import { workingContextSuffix } from "./working-context"
import { TOOL_RECOVERY_INSTRUCTIONS } from "./tool-checkpoints"
import { goalContext } from "./goals"
import { rollingContext } from "./rolling-context"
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
		const suffix = await workingContextSuffix(context.mcpLease, context.toolExposure, context.settings, signal)
		const systems = context.systemMessages.map((message) => {
			if (message.role !== "system") return message
			let content = message.content
			if (typeof content === "string") {
				if (context.roomPrompt) content = content.replace(`\n\n${context.roomPrompt}`, "")
				content = `${content}\n\n${TOOL_RECOVERY_INSTRUCTIONS}${suffix ? `\n\n${suffix}` : ""}`
			} else content = [...content, { type: "text", text: `${TOOL_RECOVERY_INSTRUCTIONS}\n\n${suffix}` }]
			return { ...message, content }
		})
		const goal = goalContext(sessionId, context.cleanMessages)
		if (goal) systems.push({ role: "system", content: goal })
		const window = resolvePlanningContextWindow(context.settings.contextSize, context.modelContextWindow)
		const tools = context.toolExposure.visibleTools()
		const history = boundModelToolMessages(
			context.cleanMessages,
			getToolJobStore(),
			sessionId,
			resultContextBudget(window),
		)
		const combined: OpenAI.Chat.ChatCompletionMessageParam[] = [...systems, ...history]
		const selected = rollingContext(combined, {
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
			memoryOmissions: selected.memoryOmissions,
			source: "preview",
			capturedAt: Date.now(),
			request: JSON.parse(JSON.stringify(request)) as ChatModelRequest,
		}
	} finally {
		await context.mcpLease.release()
	}
}
