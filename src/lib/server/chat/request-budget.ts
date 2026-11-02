import { contextCall } from "./context-engine.ts"
import { inheritMessageReference } from "./message-projection"
import type OpenAI from "openai"
import type { ToolJobStore } from "../tools/jobs/store"
import { MODEL_RESULT_BYTES } from "../tools/result-context"

type Message = OpenAI.Chat.ChatCompletionMessageParam

/** Project executed tool arguments as observations; exact arguments stay in the job ledger/transcript. */
export function boundModelToolMessages(
	messages: Message[],
	db: ToolJobStore | undefined,
	sessionId: string,
	budget = MODEL_RESULT_BYTES,
): Message[] {
	const ids = contextCall<string[]>("oversized-calls", [messages, budget])
	const jobs = Object.fromEntries(
		ids.flatMap((id) => {
			const row = db?.latestCall(id, sessionId)
			return row ? [[id, row.id]] : []
		}),
	)
	const selected = contextCall<{ messages: Message[]; changed: boolean[] }>("bound-tools", [messages, jobs, budget])
	return selected.messages.map((message, index) =>
		selected.changed[index] ? inheritMessageReference(messages[index], message) : messages[index],
	)
}

export function requestBudgetBreakdown(messages: Message[], tools: OpenAI.Chat.ChatCompletionTool[] = []) {
	return contextCall<{ instructions: number; tools: number; requests: number; observations: number; total: number }>(
		"breakdown",
		[messages, tools],
	)
}
export function responseReserve(contextWindow: number, requested?: number): number {
	return contextCall("reserve", [contextWindow, requested])
}
export function assertRequestBudget(
	messages: Message[],
	tools: OpenAI.Chat.ChatCompletionTool[],
	contextWindow: number,
	reserved: number,
): void {
	contextCall("assert-budget", [messages, tools, contextWindow, reserved])
}
