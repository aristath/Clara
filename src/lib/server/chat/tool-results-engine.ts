import { chatsDirectory } from "./file-store.ts"
import { currentUserId } from "../core/users.ts"
import { conversationStateQuery } from "./state-engine.ts"
import { JobStorageError } from "../tools/jobs/records.ts"
import type { ToolJobStore } from "../tools/jobs/store.ts"

/** Keep the same intent through one bounded reconnect; the job owner restores its guards. */
export function toolResultQuery<T>(command: string, fields: Record<string, unknown> = {}, jobs?: ToolJobStore): T {
	const filesystem = ![
		"page",
		"estimate",
		"message-reference",
		"parse-reference",
		"retrieval-instruction",
		"checkpoint-parts",
		"materialize-inline",
	].includes(command)
	const frame = {
		...(filesystem ? { directory: chatsDirectory(), userId: currentUserId() } : {}),
		command,
		now: Date.now(),
		...fields,
	}
	if (!jobs) return conversationStateQuery("toolResults", frame)
	try {
		return jobs.files.request("toolContext", frame)
	} catch (error) {
		if (!(error instanceof JobStorageError)) throw error
		return jobs.files.request("toolContext", { ...frame, recovering: true })
	}
}
