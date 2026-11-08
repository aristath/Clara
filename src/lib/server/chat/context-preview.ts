import type { ChatContextSnapshot } from "@clara/shared"
import { domainQueryAsync } from "../core/domain-client"
import { ContextTemplateError } from "./context-template"

/** Read-only native assembly; the sent request retains run-specific state. */
export async function previewChatContext(
	sessionId: string,
	signal: AbortSignal,
	agentId?: string,
	temperature?: number,
	countTokens?: boolean,
): Promise<ChatContextSnapshot> {
	const reply = await domainQueryAsync<ChatContextSnapshot>(
		{
			domain: "chat-background",
			command: "preview-context",
			body: { sessionId, messages: [], agentId, temperature, ...(countTokens ? { countTokens: true } : {}) },
		},
		undefined,
		signal,
	)
	if (reply.error) {
		if (/^(Invalid context template|Cannot read (default )?context template)/.test(reply.error))
			throw new ContextTemplateError(reply.error)
		throw new Error(reply.error)
	}
	return reply.result
}
