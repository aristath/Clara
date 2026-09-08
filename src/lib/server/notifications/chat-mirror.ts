import { onChatRunComplete, type ChatRun, type ChatRunStatus } from "$lib/server/chat/run-state"
import { currentUserId, runWithUserContext } from "$lib/server/core/users"
import { getSessionsHandle } from "$lib/server/core/user-db"
import { visibleTelegramReply } from "$lib/server/integrations/telegram-session"
import { enqueueMobileNotification, type MobileNotificationInput } from "./store"
import { sessionIsPrivate } from "$lib/server/chat/privacy"

let registered = false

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
			: visibleTelegramReply(run.assistantContent)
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

function nonBlank(value: string | undefined, fallback: string): string {
	const clean = value?.trim()
	if (!clean) return fallback
	return clean
}

/** Queue finished chat turns for every paired phone; delivery itself happens only through Pipe sync. */
export function registerMobileNotificationMirror(): void {
	if (registered) return
	registered = true
	onChatRunComplete((run, status, error) => {
		const userId = currentUserId()
		void runWithUserContext(userId, () => {
			const row = getSessionsHandle().stmts.getSession.get(run.sessionId) as
				| { name?: string; meta?: string | null }
				| undefined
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
