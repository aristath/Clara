import { emitActivity } from "../observability/activity.ts"
import { conversationStateQuery } from "./state-engine.ts"
import { chatStore } from "./file-store.ts"
import type { ChatRun } from "./run-state.ts"
import type { MessageContent } from "@clara/shared"

export interface RunTransition {
	messageId: number
	createdAt: number
	contentHash: string
	status: ChatRun["status"]
	error?: string | null
	content?: MessageContent
	readUpdated?: boolean
	published?: boolean
}
/** Only the current assistant row crosses the pipe; the archive stays with its owner. */
export function transitionRun(run: ChatRun, command: string, fields: Record<string, unknown> = {}): RunTransition {
	const files = chatStore(run.userId)
	const reply = conversationStateQuery<RunTransition>("chatRun", {
		directory: files.directory,
		sessionId: run.sessionId,
		userId: run.userId,
		runId: run.id,
		command,
		messageId: run.assistantMessageId,
		messageCreatedAt: run.assistantMessageCreatedAt,
		rootMessageId: run.rootAssistantMessageId,
		contentHash: run.durableContentHash,
		now: Date.now(),
		...fields,
	})
	if (reply.readUpdated)
		emitActivity({ type: "chat.read-state.updated", userId: run.userId, sessionId: run.sessionId })
	run.durableContentHash = reply.contentHash
	if (command === "create") files.notifyNativeSessionChange()
	return reply
}
export function projectRunEvents(events: unknown[]): MessageContent {
	return conversationStateQuery("chatRun", { command: "project", events })
}
