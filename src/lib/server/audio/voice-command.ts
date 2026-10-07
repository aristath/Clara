import type { Asset } from "$lib/types/chat"
import { appendChatMessage, chatSessionIsLocked, getChatSession, loadChatMessages } from "../chat/sessions"
import { enqueueSteer, getSteerableChatRun, hasRunningChatRun, startPersistentChatRun } from "../chat/runner"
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
		throw new Error("The selected voice chat is missing or archived. Select another chat in Settings.")
	if (chatSessionIsLocked(sessionId))
		throw new Error("The selected voice chat is locked. Unlock it before listening.")
	return session
}

/** Uses the same persisted message, steer and run paths as an ordinary chat send. */
export function submitVoiceCommand(sessionId: string, text: string, asset: Asset) {
	const session = requireVoiceChat(sessionId)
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
	if (!active && hasRunningChatRun(sessionId))
		throw new Error("The voice chat is finishing a response. Try again when it finishes.")
	const message = appendChatMessage(sessionId, "user", content)
	if (!message) throw new Error("The selected voice chat was deleted")
	if (active) {
		active.voiceReply = true
		enqueueSteer(active, { messageId: message.id, content })
		return
	}
	const { run, completion } = startPersistentChatRun({
		sessionId,
		agentId: session.agent_id ?? undefined,
		messages: loadChatMessages(sessionId).map((message) => ({
			id: message.id,
			role: message.role === "assistant" ? "assistant" : "user",
			content: message.content,
		})),
	})
	run.voiceReply = true
	void completion
}
