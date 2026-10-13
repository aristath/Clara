import { join } from "node:path"
import { messageHasContent } from "@clara/shared"
import { chatStore, type FileChatStore } from "./file-store.ts"
import { readChatRecord, writeChatRecord } from "./file-records.ts"
import { allChatRunRecords } from "../observability/chat-run-history.ts"

/** One startup pass preserves durable partial output and removes only empty placeholders. */
export function recoverFileChats(files: FileChatStore = chatStore(), now = Date.now()): void {
	for (const chat of files.list()) {
		for (const message of chat.messages) {
			if (message.state !== "streaming") continue
			if (messageHasContent(message.content))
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
		const path = join(files.directory, ".runs", `${run.id}.json`)
		const current = readChatRecord<typeof run>(path)
		if (current?.status === "running")
			writeChatRecord(path, {
				...current,
				status: "interrupted",
				error: current.error ?? "Process restarted before this run finished",
				updatedAt: now,
			})
	}
}
