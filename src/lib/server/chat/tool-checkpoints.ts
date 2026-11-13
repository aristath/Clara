import { toolResultQuery } from "./tool-results-engine.ts"
import type { ToolJobStore } from "../tools/jobs/store.ts"
import type { ToolResult } from "../tools/types.ts"
import type { ToolResultPart } from "../../../../apps/clara-ui/src/browser/index.js"
import type OpenAI from "openai"

type Message = OpenAI.Chat.ChatCompletionMessageParam

export function toolCheckpointParts(messages: unknown[]): ToolResultPart[] {
	return messages.length ? toolResultQuery("checkpoint-parts", { messages }) : []
}

export function reuseAcceptedToolJob(
	db: ToolJobStore,
	ids: string[],
	sessionId: string,
	userId: string,
	name: string,
	args: Record<string, unknown>,
): ToolResult | undefined {
	return toolResultQuery<ToolResult | null>("reuse", { ids, sessionId, userId, name, args }, db) ?? undefined
}
export function collapseToolCheckpoints(
	db: ToolJobStore,
	messages: Message[],
	sessionId: string,
	budget: number,
): { indexes: number[]; message: Message; publish: boolean } | null {
	return messages.length ? toolResultQuery("checkpoint-collapse", { messages, sessionId, budget }, db) : null
}
export function acknowledgeToolCheckpoints(db: ToolJobStore, sessionId: string, contents: string[]): void {
	toolResultQuery("checkpoint-ack", { sessionId, contents }, db)
}
