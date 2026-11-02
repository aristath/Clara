import { createHash } from "node:crypto"
import { join } from "node:path"
import { userDataDir } from "../core/users"
import { readChatRecord, writeChatRecord } from "../chat/file-records"

/** Existing conversation revision observations; reads are optional, never an editing prerequisite. */
export function memoryRevisions(sessionId: string, root: string, documents: { id: string; hash?: string }[] = []) {
	const path = join(
		userDataDir(),
		"working-memory",
		`${createHash("sha256").update(sessionId).digest("hex")}.memories.json`,
	)
	const revisions = readChatRecord<Record<string, string>>(path) ?? {}
	for (const document of documents) if (document.hash) revisions[`${root}:${document.id}`] = document.hash
	if (documents.length) writeChatRecord(path, revisions)
	return revisions
}
