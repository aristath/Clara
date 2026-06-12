import { error, json } from "$lib/server/http-kit"
import type OpenAI from "openai"
import type { RequestHandler } from "$lib/server/http-kit"
import { errorMessage, errorStatus } from "@clara/shared"
import { compactConversation } from "$lib/server/chat/compaction"
import { getChatSession, loadChatMessages, replaceChatMessages } from "$lib/server/chat/sessions"
import { loadSettings } from "$lib/server/core/settings"
import { createLLMClient } from "$lib/server/integrations/llm"
import { displayText } from "$lib/types/chat"

export const POST: RequestHandler = async ({ params, request }) => {
	try {
		if (!getChatSession(params.id)) error(404, "Session not found")

		const settings = await loadSettings()
		if (!settings.defaultModel) error(400, "No model selected - configure one in settings")

		const messages = loadChatMessages(params.id)
			.filter((message) => message.role === "user" || message.role === "assistant")
			.map((message) => ({
				role: message.role as "user" | "assistant",
				content: displayText(message.content),
			})) satisfies OpenAI.Chat.ChatCompletionMessageParam[]

		const compacted =
			messages.length === 0
				? []
				: await compactConversation(
						createLLMClient(settings.llmBaseUrl, settings.llmApiKey),
						settings.defaultModel,
						messages,
						"",
						request.signal,
					)

		if (!replaceChatMessages(params.id, compacted)) error(404, "Session not found")
		return json({ messages: compacted })
	} catch (err: unknown) {
		if (errorStatus(err)) throw err
		console.error("Failed to compact session:", errorMessage(err))
		throw err
	}
}
