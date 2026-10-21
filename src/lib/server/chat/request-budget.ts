import { isRuntimeObservation } from "@clara/shared"
import { inheritMessageReference } from "./message-projection"
import type OpenAI from "openai"
import type { ToolJobStore } from "../tools/jobs/store"
import { estimateRequestSafetyTokens, contextSafetyMargin } from "./context-budget"
import { MODEL_RESULT_BYTES, boundedResultText } from "../tools/result-context"

type Message = OpenAI.Chat.ChatCompletionMessageParam

/** Project executed tool arguments as observations; exact arguments stay in the job ledger/transcript. */
export function boundModelToolMessages(
	messages: Message[],
	db: ToolJobStore | undefined,
	sessionId: string,
	budget = MODEL_RESULT_BYTES,
): Message[] {
	return messages
		.map((message) => {
			if (message.role === "tool" && typeof message.content === "string")
				return { ...message, content: boundedResultText(message.content, undefined, budget) }
			if (message.role !== "assistant" || !message.tool_calls?.length) return message
			return {
				...message,
				tool_calls: message.tool_calls.map((call) => {
					if (call.type !== "function" || Buffer.byteLength(call.function.arguments) <= budget) return call
					const row = db?.latestCall(call.id, sessionId)
					return {
						...call,
						function: {
							...call.function,
							arguments: JSON.stringify({
								arguments_omitted: true,
								...(row
									? { arguments_id: `job:${row.id}:arguments` }
									: { history: "read_chat_messages" }),
							}),
						},
					}
				}),
			}
		})
		.map((projected, index) => inheritMessageReference(messages[index], projected))
}

export function requestBudgetBreakdown(messages: Message[], tools: OpenAI.Chat.ChatCompletionTool[] = []) {
	const cost = (items: Message[]) => estimateRequestSafetyTokens(items, [])
	return {
		instructions: cost(
			messages.filter((m) => (m.role === "system" || m.role === "developer") && !isRuntimeObservation(m)),
		),
		tools: estimateRequestSafetyTokens([], tools),
		requests: cost(messages.filter((m) => m.role === "user" && !isRuntimeObservation(m))),
		observations: cost(
			messages.filter(
				(m) => isRuntimeObservation(m) || (m.role !== "system" && m.role !== "developer" && m.role !== "user"),
			),
		),
		total: estimateRequestSafetyTokens(messages, tools),
	}
}

export function responseReserve(contextWindow: number, requested?: number): number {
	return Math.max(
		256,
		Math.min(
			typeof requested === "number" && Number.isFinite(requested) ? requested : 64_000,
			Math.floor(contextWindow / 4),
		),
	)
}

/** Check essential inputs before preparing the rolling window, then check the entire final wire request. */
export function assertRequestBudget(
	messages: Message[],
	tools: OpenAI.Chat.ChatCompletionTool[],
	contextWindow: number,
	reserved: number,
): void {
	const components = requestBudgetBreakdown(messages, tools)
	const available = contextWindow - contextSafetyMargin(contextWindow) - reserved
	if (components.total >= available)
		throw new Error(
			`Model context budget exceeded: ${components.total} safety-estimated input tokens, ${available} available after reserving ${reserved} response tokens. Components: instructions=${components.instructions}, tools=${components.tools}, requests=${components.requests}, observations=${components.observations}. Read saved result references or reduce the oversized input.`,
		)
}
