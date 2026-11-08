import { appendChatMessage, chatSessionIsLocked, getChatSession, loadChatMessages } from "../chat/sessions"
import { abortChatRun, startPersistentChatRun } from "../chat/runner"
import { getChatRunAsync, onChatRunComplete } from "../chat/run-state"
import { currentUserId, runWithUserContext } from "../core/users"
import type { MessageContent, VoiceTranscription } from "@clara/shared"

export function requireVoiceChat(sessionId: string) {
	const session = getChatSession(sessionId)
	if (!session || session.archived_at)
		throw new Error(
			"The selected voice chat is missing or archived. Select another chat and enable listening in its chat settings.",
		)
	if (chatSessionIsLocked(sessionId))
		throw new Error("The selected voice chat is locked. Unlock it before listening.")
	return session
}

const pendingReplies = new Map<string, { unsubscribe: () => void }>()

async function startVoiceReply(sessionId: string) {
	const session = requireVoiceChat(sessionId)
	const { completion } = await startPersistentChatRun({
		sessionId,
		agentId: session.agent_id ?? undefined,
		messages: loadChatMessages(sessionId).map((message) => ({
			id: message.id,
			role: message.role === "assistant" ? "assistant" : "user",
			content: message.content,
		})),
	})
	void completion
}

/** Persist speech, interrupt the current run, then reply after its cancellation settles. */
export async function submitVoiceCommand(sessionId: string, text: string, transcriptions?: VoiceTranscription[]) {
	text = text.trim()
	if (!text) return
	requireVoiceChat(sessionId)
	const content: MessageContent = {
		version: 2,
		parts: [{ type: "text", text, source: "speech", ...(transcriptions ? { transcriptions } : {}) }],
	}
	const active = await getChatRunAsync(null, sessionId)
	const message = appendChatMessage(sessionId, "user", content)
	if (!message) throw new Error("The selected voice chat was deleted")
	if (active?.status === "running") {
		const userId = currentUserId(),
			key = `${userId}:${sessionId}`
		if (pendingReplies.has(key)) return
		const pending: { unsubscribe: () => void } = { unsubscribe: () => undefined }
		pendingReplies.set(key, pending)
		pending.unsubscribe = onChatRunComplete((run) => {
			if (run.sessionId !== sessionId || currentUserId() !== userId) return
			if (pendingReplies.get(key) !== pending) return
			pending.unsubscribe()
			pending.unsubscribe = () => undefined
			queueMicrotask(() => {
				void runWithUserContext(userId, async () => {
					if (pendingReplies.get(key) !== pending) return
					pendingReplies.delete(key)
					try {
						if ((await getChatRunAsync(null, sessionId))?.status !== "running")
							await startVoiceReply(sessionId)
					} catch {
						/* The already-persisted command remains available if the chat was locked or deleted. */
					}
				})
			})
		})
		if (active) await abortChatRun(active)
		return
	}
	await startVoiceReply(sessionId)
}
