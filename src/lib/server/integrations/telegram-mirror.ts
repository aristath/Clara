import { errorMessage } from "@clara/shared"
import { onChatRunComplete } from "../chat/run-state"
import { currentUserId, runWithUserContext } from "../core/users"
import { loadTelegramConfig, sendTelegramMessage, telegramConfigured } from "./telegram"
import { getRemoteSessionId, visibleTelegramReply } from "./telegram-session"

let registered = false

/**
 * Register the Telegram outbound mirror. Whenever a chat run completes in the user's Remote
 * session (the Telegram-backed conversation), the finalized assistant turn is sent to Telegram.
 * This is the single send path for conversational replies; the bridge no longer sends directly.
 */
export function registerTelegramMirror(): void {
	if (registered) return
	registered = true

	onChatRunComplete((run, status, error) => {
		if (!run.sessionId) return
		if (status !== "done" && status !== "error") return
		// Capture the user context synchronously; the actual send is async and best-effort.
		const userId = currentUserId()
		const sessionId = run.sessionId
		const content = run.assistantContent
		void runWithUserContext(userId, async () => {
			try {
				const config = await loadTelegramConfig()
				if (!telegramConfigured(config)) return
				if (getRemoteSessionId(config) !== sessionId) return
				const text =
					status === "error" ? `Assistant error: ${error ?? "unknown error"}` : visibleTelegramReply(content)
				if (!text.trim()) return
				await sendTelegramMessage(text, { config, userId })
			} catch (err: unknown) {
				console.warn(`[telegram] mirror failed: ${errorMessage(err)}`)
			}
		})
	})
}
