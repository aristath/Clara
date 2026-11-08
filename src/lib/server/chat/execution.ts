import type { IncomingChatMessage } from "./messages"
import type { ChatRun } from "./run-state"
import { domainQueryAsync, executionHostIdentity, registerExecutionHost } from "../core/domain-client"

export interface ChatRequestBody {
	messages: IncomingChatMessage[]
	agentId?: string
	skillId?: string
	temperature?: number
	maxTokens?: number
	/** Start a fresh reasoning-enabled assistant turn after this completed response. */
	newThoughtMessageId?: number
	/** Internal provenance for a self-scheduled continuation; never supplied by a user turn. */
	followUp?: boolean
	sessionId?: string
	/** Internal durable restart checkpoint, supplied by the message dispatcher. */
	resumeJobIds?: string[]
	toolFailureIds?: number[]
}

/** Go owns the model, tools and completion; this caller only awaits its data result. */
export async function executeChatRun(run: ChatRun, body: ChatRequestBody): Promise<void> {
	registerExecutionHost()
	const reply = await domainQueryAsync({
		domain: "chat-execution",
		command: "execute",
		user: run.userId,
		id: run.id,
		body,
		executionHost: executionHostIdentity,
	})
	if (reply.error) throw new Error(reply.error)
}
