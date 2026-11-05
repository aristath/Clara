import { conversationStateQuery } from "./state-engine.ts"
import { chatStore, ChatFileError } from "./file-store.ts"
import { unlockedSessionIds } from "./privacy.ts"
import { currentUserId } from "../core/users.ts"
import type { ToolPermissionScope } from "../tools/permissions"

/** Pure policy retries through the existing bridge; callbacks and run state remain in Core. */
export function toolPolicy<T>(command: string, scope?: ToolPermissionScope, fields: Record<string, unknown> = {}): T {
	const userId = currentUserId()
	try {
		return conversationStateQuery("tool-policy", {
			command,
			userId,
			unlocked: unlockedSessionIds(userId),
			...(scope
				? {
						scope: {
							profile: scope.profile,
							sessionId: scope.sessionId,
							settings: { toolPermissions: scope.settings.toolPermissions },
						},
					}
				: {}),
			...(scope?.sessionId || fields.sessionId ? { directory: chatStore().directory } : {}),
			...fields,
		})
	} catch (cause) {
		if (cause instanceof Error && typeof (cause as Error & { historyError?: string }).historyError === "string")
			throw new ChatFileError((cause as Error & { historyError: string }).historyError, cause)
		throw cause
	}
}
