import type OpenAI from "openai"
import type { Database } from "better-sqlite3"
import { toWireMessages } from "./messages"
import { estimateRequestSafetyTokens } from "./compaction"
import { boundModelToolMessages } from "./request-budget"
import { activateTrimmedContext, type ActiveContextSnapshot } from "./context-store"

type Message = OpenAI.Chat.ChatCompletionMessageParam
/** Evict complete durable exchanges, preserving exact user requests and native tool pairs. */
export async function trimStoredContext(input: {
	sessionId: string
	snapshot: ActiveContextSnapshot
	database: Database
	model: string
	systemMessages: Message[]
	pendingMessages: Message[]
	protectedMessages: Message[]
	tools: OpenAI.Chat.ChatCompletionTool[]
	tokenLimit: number
	resultBudget: number
	signal?: AbortSignal
}) {
	const rows = input.snapshot.messages
	const wire = await Promise.all(
		rows.map(async (row) =>
			boundModelToolMessages(
				await toWireMessages(
					{ role: row.role === "user" ? "user" : "assistant", content: row.content },
					{ model: input.model },
				),
				input.database,
				input.sessionId,
				input.resultBudget,
			),
		),
	)
	const protectedKeys = new Set(input.protectedMessages.map((message) => JSON.stringify(message)))
	const latestUser = rows.findLastIndex((row) => row.role === "user")
	const pinned = new Set(
		rows.flatMap((row, index) =>
			row.role === "user" &&
			(index === latestUser || wire[index].some((message) => protectedKeys.has(JSON.stringify(message))))
				? [index]
				: [],
		),
	)
	const retained = new Set(rows.map((_, index) => index))
	const candidate = () => [
		...input.systemMessages,
		...wire.flatMap((messages, index) => (retained.has(index) ? messages : [])),
		...input.pendingMessages,
	]
	const essentials = [
		...input.systemMessages,
		...wire.flatMap((messages, index) => (pinned.has(index) ? messages : [])),
		...input.pendingMessages,
	]
	const minimum = estimateRequestSafetyTokens(essentials, input.tools) + 256
	const limit = Math.max(input.tokenLimit, minimum)
	// Newest work is removed only if all older optional exchanges are already gone.
	for (let index = 0; index < rows.length; index++) {
		if (estimateRequestSafetyTokens(candidate(), input.tools) < limit) break
		if (!pinned.has(index)) retained.delete(index)
	}
	const messages = candidate()
	input.signal?.throwIfAborted()
	const commit = activateTrimmedContext(
		{
			sessionId: input.sessionId,
			expectedSnapshotId: input.snapshot.snapshotId,
			expectedMessages: input.snapshot.messages,
			coveredMessageIds: rows.map((row) => row.id),
			retainedMessageIds: rows.flatMap((row, index) => (retained.has(index) ? [row.id] : [])),
		},
		input.database,
	)
	return {
		...commit,
		messages,
		safetyTokens: estimateRequestSafetyTokens(messages, input.tools),
		omittedMessages: rows.length - retained.size,
		reducedMessages: 0,
	}
}
