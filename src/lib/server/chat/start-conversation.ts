import { createHash, randomUUID } from "node:crypto"
import { textContent } from "$lib/types/chat"
import { currentUserId, DEFAULT_USER_ID, isReservedUserId, runWithUserContext } from "../core/users"
import { chatStore } from "./file-store"

/** Save an assistant-first conversation atomically for the web UI. */
export function startConversation(input: { title: string; message: string; invocationId?: string }) {
	const sourceUserId = currentUserId()
	const userId = isReservedUserId(sourceUserId) ? DEFAULT_USER_ID : sourceUserId
	if (isReservedUserId(userId)) throw new Error("A user account is required to receive a new chat")
	const id = input.invocationId
		? `clara_${createHash("sha256")
				.update(JSON.stringify([sourceUserId, input.invocationId]))
				.digest("hex")
				.slice(0, 32)}`
		: randomUUID()
	return runWithUserContext(userId, () => {
		const files = chatStore()
		const now = Date.now()
		let chat = files.read(id)
		if (!chat) {
			chat = {
				metadata: {
					format: 2,
					id,
					name: input.title,
					name_source: "manual",
					created_at: now,
					updated_at: now,
					agent_id: null,
					archived_at: null,
					meta: { initiated_by_clara: true },
				},
				messages: [
					{
						id: files.nextMessageId(),
						session_id: id,
						role: "assistant",
						content: textContent(input.message),
						created_at: now,
						state: "final",
						kind: "raw",
						finalized_at: now,
					},
				],
			}
			files.write(chat, true)
		}
		if (chat.metadata.meta.initiated_by_clara !== true) throw new Error("Conversation ID is already in use")
		return { user_id: userId, session_id: id }
	})
}
