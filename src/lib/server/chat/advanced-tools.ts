import { getSessionsHandle } from "../core/user-db"
import { currentUserId } from "../core/users"
import { parseWorkerSessionMetadata } from "./internal-sessions"
import { parseSessionMetadata, sessionIsLocked } from "./privacy"

export const ADVANCED_TOOL_NAMES = new Set([
	"run_shell",
	"read_file",
	"write_file",
	"list_directory",
	"read_tool_result",
])

/** Workers inherit the originating chat's live preference; missing preferences are off. */
export function sessionAdvancedToolsEnabled(sessionId: string | undefined): boolean {
	const visited = new Set<string>()
	while (sessionId && !visited.has(sessionId) && visited.size < 32) {
		visited.add(sessionId)
		const session = getSessionsHandle().stmts.getSession.get(sessionId) as { meta?: string | null } | undefined
		if (!session || sessionIsLocked({ id: sessionId, name: "", meta: session.meta })) return false
		const worker = parseWorkerSessionMetadata(session.meta)
		if (worker) {
			if (worker.system.ownerUserId !== currentUserId()) return false
			sessionId = worker.system.parentSessionId
			continue
		}
		return parseSessionMetadata(session.meta).advanced_tools_enabled === true
	}
	return false
}
