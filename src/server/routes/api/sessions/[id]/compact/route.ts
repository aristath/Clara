import { error, json } from "$lib/server/http-kit"
import type { RequestHandler } from "$lib/server/http-kit"
import { errorMessage, errorStatus } from "@clara/shared"
import { compactStoredConversation, resolveEffectiveContextWindow } from "$lib/server/chat/compaction"
import { chatSessionIsLocked, getChatSession, loadChatMessages, replaceChatMessages } from "$lib/server/chat/sessions"
import { loadSettings } from "$lib/server/core/settings"
import { createLLMClient, fetchModelContextWindow } from "$lib/server/integrations/llm"

export const POST: RequestHandler = async ({ params, request }) => {
	try {
		if (!getChatSession(params.id)) error(404, "Session not found")
		if (chatSessionIsLocked(params.id)) error(423, "Session is locked")

		const messages = loadChatMessages(params.id)
			.filter((message) => message.role === "user" || message.role === "assistant")
			.map((message) => ({
				role: message.role as "user" | "assistant",
				content: message.content,
			}))
		if (messages.length === 0) return json({ messages: [] })
		if (messages.filter((message) => message.role === "user").length < 2) {
			error(409, "Nothing older can be compacted without replacing the latest user request")
		}

		const settings = await loadSettings()
		if (!settings.defaultModel) error(400, "No model selected - configure one in settings")
		const modelContextWindow = await fetchModelContextWindow(
			settings.llmBaseUrl,
			settings.llmApiKey,
			settings.defaultModel,
			request.signal,
		)
		const effectiveContextWindow = resolveEffectiveContextWindow(settings.contextSize, modelContextWindow)
		if (!effectiveContextWindow) {
			error(
				503,
				"Cannot determine the model context window safely. Restore router model metadata or set a trusted context limit override in settings.",
			)
		}

		const compacted = (
			await compactStoredConversation(
				createLLMClient(settings.llmBaseUrl, settings.llmApiKey),
				settings.defaultModel,
				messages,
				request.signal,
				{
					keepRecentTokens: settings.contextCompaction?.keepRecentTokens ?? 16_000,
					summaryMaxTokens: settings.contextCompaction?.summaryMaxTokens ?? 8_000,
					contextWindow: effectiveContextWindow,
				},
			)
		).storedMessages

		if (!replaceChatMessages(params.id, compacted)) error(404, "Session not found")
		return json({ messages: compacted })
	} catch (err: unknown) {
		if (errorStatus(err)) throw err
		console.error("Failed to compact session:", errorMessage(err))
		throw err
	}
}
