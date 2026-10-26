import { messageHasContent } from "@clara/shared"
import { chatStore, type FileChatStore } from "./file-store.ts"
import { updateDocument, placeDocument } from "./document.ts"
import { allChatRunRecords } from "../observability/chat-run-history.ts"

/** One startup pass preserves durable partial output and removes only empty placeholders. */
export function recoverFileChats(files: FileChatStore = chatStore(), now = Date.now()): void {
	for (const chat of files.list()) {
		placeDocument(files.directory, chat.metadata.id, chat.metadata.archived_at !== null)
		for (const message of chat.messages) {
			if (message.state !== "streaming") continue
			if (messageHasContent(message.content) || Object.keys(message.actions ?? {}).length)
				files.updateMessage(
					chat.metadata.id,
					message.id,
					(m) => {
						m.state = "final"
						m.finalized_at = now
					},
					chat.metadata.updated_at,
				)
			else files.deleteMessage(chat.metadata.id, message.id, chat.metadata.updated_at)
		}
	}
	for (const run of allChatRunRecords(files.directory)) {
		if (run.status !== "running") continue
		if (run.refId)
			updateDocument(files.directory, run.refId, (chat) => {
				chat.state!.runs![run.id] = {
					...run,
					status: "interrupted",
					error: run.error ?? "Process restarted before this run finished",
					updatedAt: now,
				}
			})
	}
}
