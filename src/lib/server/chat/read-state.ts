import { conversationStateQuery } from "./state-engine.ts"
import { emitActivity } from "../observability/activity.ts"
import { readChatState, saveChatState } from "./document.ts"
import type { FileChatMessage } from "./markdown.ts"

interface ReadState {
	version: 1
	throughId: number
	pending: Record<string, string>
}

/** Public output only: changes to thoughts and tool receipts do not create unread replies. */
export function publicReplyToken(message: Pick<FileChatMessage, "role" | "state" | "content">): string | null {
	return conversationStateQuery("chatRun", { command: "reply-token", message })
}

function readState(directory: string, sessionId: string): ReadState | null {
	const value = readChatState<ReadState>(directory, sessionId, "read")
	if (!value) return null
	if (
		value.version !== 1 ||
		!Number.isSafeInteger(value.throughId) ||
		value.throughId < 0 ||
		!value.pending ||
		typeof value.pending !== "object" ||
		Array.isArray(value.pending) ||
		Object.entries(value.pending).some(
			([id, token]) =>
				!/^[1-9]\d*$/.test(id) ||
				!Number.isSafeInteger(Number(id)) ||
				typeof token !== "string" ||
				!/^[a-f0-9]{64}$/.test(token),
		)
	)
		throw new Error("Invalid chat read state; the saved record has been preserved")
	return value
}

export function pendingReadTokens(directory: string, sessionId: string): Record<string, string> {
	return readState(directory, sessionId)?.pending ?? {}
}

/** Each version is acknowledged separately, so stale tabs cannot clear newer output or offscreen replies. */
export function acknowledgeReplies(
	directory: string,
	sessionId: string,
	messages: FileChatMessage[],
	receipts: { id: number; token: string }[],
	userId: string,
): { id: number; token: string }[] {
	const state = readState(directory, sessionId) ?? { version: 1 as const, throughId: 0, pending: {} }
	const current = new Map(messages.map((message) => [message.id, publicReplyToken(message)]))
	const accepted = receipts.filter((receipt) => current.get(receipt.id) === receipt.token)
	let changed = false
	for (const receipt of accepted) {
		if (state.pending[receipt.id] === receipt.token) {
			delete state.pending[receipt.id]
			changed = true
		}
		if (receipt.id > state.throughId) {
			state.throughId = receipt.id
			changed = true
		}
	}
	if (changed) {
		saveChatState(directory, sessionId, "read", state)
		emitActivity({ type: "chat.read-state.updated", userId, sessionId })
	}
	return accepted
}
