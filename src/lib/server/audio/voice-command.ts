import type { Asset } from "$lib/types/chat"
import { appendChatMessage, chatSessionIsLocked, getChatSession, loadChatMessages } from "../chat/sessions"
import { enqueueSteer, getSteerableChatRun, hasRunningChatRun, startPersistentChatRun } from "../chat/runner"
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

const pendingReplies = new Set<string>()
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

/** Uses the same persisted message, steer and run paths as an ordinary chat send. */
export function submitVoiceCommand(sessionId: string, text: string, asset: Asset) {
	requireVoiceChat(sessionId)
	const content: MessageContent = {
		version: 1,
		parts: [
			{ type: "text", text },
			{
				type: "audio",
				assetId: asset.id,
				mimeType: asset.mimeType,
				filename: asset.filename,
				url: asset.url,
				sizeBytes: asset.sizeBytes,
				source: "tool",
				transcript: text,
			},
		],
	}
	const active = getSteerableChatRun(sessionId)
	const message = appendChatMessage(sessionId, "user", content)
	if (!message) throw new Error("The selected voice chat was deleted")
	if (active) {
		enqueueSteer(active, { messageId: message.id, content })
		return
	}
	if (hasRunningChatRun(sessionId)) {
		const userId = currentUserId(),
			key = `${userId}:${sessionId}`
		if (pendingReplies.has(key)) return
		pendingReplies.add(key)
		const unsubscribe = onChatRunComplete((run) => {
			if (run.sessionId !== sessionId || currentUserId() !== userId) return
			unsubscribe()
			pendingReplies.delete(key)
			queueMicrotask(() =>
				runWithUserContext(userId, () => {
					try {
						if (!hasRunningChatRun(sessionId)) startVoiceReply(sessionId)
					} catch {
						/* The already-persisted command remains available if the chat was locked or deleted. */
					}
				}),
			)
		})
		return
	}
	startVoiceReply(sessionId)
}
