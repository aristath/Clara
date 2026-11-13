import type { SubconsciousDetail, InspectedJobDetail } from "../../../../apps/clara-ui/src/browser/index.js"
import { authenticatedUserIdFromCookies } from "../core/auth"
import { DEFAULT_USER_ID, userDataDir } from "../core/users"
import { CLARA_SCOPE_ID } from "../core/paths"
import { error, type RequestEvent } from "../http-kit"
import { chatsDirectory, ChatFileError } from "../chat/file-store"
import { conversationStateQuery } from "../chat/state-engine.ts"
import { readContextSnapshot } from "../chat/context-snapshot"
import { liveRunRead } from "../chat/live-engine"

export async function authorizeInspector(event: RequestEvent): Promise<void> {
	const user = await authenticatedUserIdFromCookies(event.cookies)
	if (!user) error(401, "Login required")
	if (user !== DEFAULT_USER_ID) error(403, "Subconscious inspection is available only to the primary account")
}
/** Native reads never enter chat or job recovery. Scope and grants come only from Core. */
function query<T>(command: string, id?: string, key?: string): T {
	let result: T | { error: string; status: number }
	try {
		const fields = {
			command,
			id,
			key,
			directory: chatsDirectory(CLARA_SCOPE_ID),
			sourceDirectory: chatsDirectory(DEFAULT_USER_ID),
			scheduleDirectory: userDataDir(CLARA_SCOPE_ID),
			primaryUserId: DEFAULT_USER_ID,
		}
		if (command === "sessions" || command === "detail") {
			const captured = command === "detail" && id ? readContextSnapshot(chatsDirectory(CLARA_SCOPE_ID), id) : null
			result = liveRunRead("inspection", {
				query: fields,
				snapshot: captured
					? { runId: captured.runId, requestIndex: captured.requestIndex, capturedAt: captured.capturedAt }
					: null,
			})
		} else result = conversationStateQuery("inspect", fields)
	} catch (cause) {
		if (cause instanceof Error && (cause as Error & { historyError?: string }).historyError)
			throw new ChatFileError((cause as Error & { historyError: string }).historyError, cause)
		throw cause
	}
	if (result && typeof result === "object" && "error" in result && "status" in result)
		error(result.status, result.error)
	return result
}
export function inspectorSessions() {
	return query<{
		sessions: import("../../../../apps/clara-ui/src/browser/index.js").InspectedSession[]
		warnings: string[]
	}>("sessions")
}
export function inspectorDetail(id: string): SubconsciousDetail {
	return query("detail", id)
}
export function inspectorContext(id: string) {
	query("admit", id)
	return { snapshot: readContextSnapshot(chatsDirectory(CLARA_SCOPE_ID), id) }
}
export function inspectorJob(id: string, key: string): InspectedJobDetail {
	return query("job", id, key)
}
export function inspectorResult(id: string, key: string): { content: string } {
	return query("result", id, key)
}
