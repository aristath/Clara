import { onChatRunComplete, type ChatRun, type ChatRunStatus } from "$lib/server/chat/run-state"
import { currentUserId, runWithUserContext } from "$lib/server/core/users"
import { getSessionsHandle } from "$lib/server/core/user-db"
import { enqueueMobileNotification, type MobileNotificationInput } from "./store"
import { sessionIsPrivate } from "$lib/server/chat/privacy"
import { stripToolTraceBlocks } from "@clara/shared"
import { isInternalSessionMetadata } from "$lib/server/chat/internal-sessions"

let unsubscribe: (() => void) | null = null

export function chatCompletionNotification(
	run: Pick<ChatRun, "id" | "sessionId" | "assistantContent">,
	status: ChatRunStatus,
	error: string | undefined,
	sessionName: string | undefined,
	privateSession = false,
): MobileNotificationInput | null {
	if (!run.sessionId || (status !== "done" && status !== "error")) return null
	const cleanError = nonBlank(error, "unknown error")
	const cleanSessionName = nonBlank(sessionName, "Clara")
	const body = privateSession
		? status === "error"
			? "Clara could not finish a private chat."
			: "Clara finished a private chat."
		: status === "error"
			? `Clara could not finish: ${cleanError}`
			: visibleChatReply(run.assistantContent)
	if (!body.trim()) return null
	return {
		dedupeKey: `chat:${run.id}:${status}`,
		kind: status === "error" ? "problem" : "chat",
		title: privateSession ? "Private chat" : status === "error" ? "Clara needs attention" : cleanSessionName,
		body,
		destination: "CHAT",
		entityId: run.sessionId,
	}
}

function visibleChatReply(text: string): string {
	return stripToolTraceBlocks(text.replace(/<think>[\s\S]*?<\/think>/g, "").replace(/<think>[\s\S]*/g, "")).trim()
}

function nonBlank(value: string | undefined, fallback: string): string {
	const clean = value?.trim()
	if (!clean) return fallback
	return clean
}

/** Queue finished chat turns for every paired phone; delivery itself happens only through Pipe sync. */
export function registerMobileNotificationMirror(): void {
	if (unsubscribe) return
	unsubscribe = onChatRunComplete((run, status, error) => {
		const userId = currentUserId()
		void runWithUserContext(userId, () => {
			const row = getSessionsHandle().stmts.getSession.get(run.sessionId) as
				| { name?: string; meta?: string | null }
				| undefined
			if (isInternalSessionMetadata(row?.meta)) return
			const notification = chatCompletionNotification(
				run,
				status,
				error,
				row?.name,
				row ? sessionIsPrivate(row) : false,
			)
			if (notification) enqueueMobileNotification(notification)
		})
	})
}

export function unregisterMobileNotificationMirror(): void {
	unsubscribe?.()
	unsubscribe = null
}
