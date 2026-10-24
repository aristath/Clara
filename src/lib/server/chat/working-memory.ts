import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { errorCode, isToolAllowed } from "@clara/shared"
import { userDataDir } from "../core/users"
import { atomicWriteFile } from "../scratchpad/utils"
import { previewText, MODEL_RESULT_BYTES } from "../tools/result-context"
import type { ToolPermissionScope } from "../tools/permissions"
import { readerContext } from "./message-reader"

export const WORKING_MEMORY_TOOLS = ["conversation_memory_read", "conversation_memory_write"] as const

export function workingMemoryPath(sessionId: string): string {
	if (!sessionId.trim()) throw new Error("Conversation memory requires an active chat session")
	const key = createHash("sha256").update(sessionId).digest("hex")
	return join(userDataDir(), "working-memory", `${key}.md`)
}

export async function readWorkingMemory(sessionId: string): Promise<string> {
	try {
		return await readFile(workingMemoryPath(sessionId), "utf8")
	} catch (error) {
		if (errorCode(error) === "ENOENT") return ""
		throw error
	}
}

export async function writeWorkingMemory(sessionId: string, content: string): Promise<void> {
	await atomicWriteFile(workingMemoryPath(sessionId), content)
}

/** Reload outside the rolling window; a transient file failure keeps the last readable note. */
export function createWorkingMemoryLoader(sessionId?: string, scope?: ToolPermissionScope) {
	let lastContent = ""
	return async (maxBytes = MODEL_RESULT_BYTES): Promise<string> => {
		if (!sessionId || (scope && !isToolAllowed(scope.settings, scope.profile, "conversation_memory_read")))
			return ""
		try {
			lastContent = await readWorkingMemory(sessionId)
		} catch (error) {
			console.warn("Conversation memory reload skipped; continuing with the last readable note:", error)
		}
		const content = previewText(lastContent, maxBytes)
		const reader = readerContext(sessionId)
		return JSON.stringify({
			content,
			...(reader ? { reader } : {}),
			...(content !== lastContent ? { truncated: true, continuation_offset: [...content].length } : {}),
		})
	}
}
