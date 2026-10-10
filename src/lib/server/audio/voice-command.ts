import { appendChatMessage, chatSessionIsLocked, getChatSession, loadChatMessages } from "../chat/sessions"
import { abortChatRun, getChatRun, hasRunningChatRun, startPersistentChatRun } from "../chat/runner"
import { onChatRunComplete } from "../chat/run-state"
import { currentUserId, runWithUserContext } from "../core/users"
import type { MessageContent } from "@clara/shared"

export function stripWakePhrase(text: string, phrase: string): string {
	const escaped = phrase
		.trim()
		.split(/\s+/)
		.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
		.join("\\s+")
	return text
		.trim()
		.replace(new RegExp(`^${escaped}(?=$|[\\s,.!?:;])(?:[\\s,.!?:;]+)?`, "i"), "")
		.trim()
}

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

/** Called at speech onset; do not start another reply until a transcript is submitted. */
export function interruptVoiceReply(sessionId: string) {
	requireVoiceChat(sessionId)
	const key = `${currentUserId()}:${sessionId}`
	pendingReplies.get(key)?.unsubscribe()
	pendingReplies.delete(key)
	const active = getChatRun(null, sessionId)
	if (active) abortChatRun(active)
}

function startVoiceReply(sessionId: string) {
	const session = requireVoiceChat(sessionId)
	const { completion } = startPersistentChatRun({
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
export function submitVoiceCommand(sessionId: string, text: string) {
	requireVoiceChat(sessionId)
	const content: MessageContent = {
		version: 2,
		parts: [{ type: "text", text, source: "speech" }],
	}
	const active = getChatRun(null, sessionId)
	const message = appendChatMessage(sessionId, "user", content)
	if (!message) throw new Error("The selected voice chat was deleted")
	if (hasRunningChatRun(sessionId)) {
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
			queueMicrotask(() =>
				runWithUserContext(userId, () => {
					if (pendingReplies.get(key) !== pending) return
					pendingReplies.delete(key)
					try {
						if (!hasRunningChatRun(sessionId)) startVoiceReply(sessionId)
					} catch {
						/* The already-persisted command remains available if the chat was locked or deleted. */
					}
				}),
			)
		})
		if (active) abortChatRun(active)
		return
	}
	startVoiceReply(sessionId)
}
