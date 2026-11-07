import { currentUserId } from "$lib/server/core/users"
import { chatStore } from "$lib/server/chat/file-store"
import { abortChatRun, getChatRun, runningChatSessionIds } from "$lib/server/chat/run-state"
import { startChatMessageQueue } from "$lib/server/chat/message-queue"
import { startPersistentChatRun, type ChatRequestBody } from "$lib/server/chat/runner"

/** Live/chat scheduling stays with its current owner until M3.5/M3.7. */
export async function jobContextEffect(args: Record<string, unknown>): Promise<unknown> {
	switch (args.command) {
		case "running":
			return runningChatSessionIds()
		case "wake":
			if (args.changed === true) chatStore().notifyNativeSessionChange()
			startChatMessageQueue()
			return null
		case "abort":
			for (const id of Array.isArray(args.sessions) ? args.sessions : []) {
				if (typeof id !== "string") continue
				const run = getChatRun(null, id)
				if (run?.userId === currentUserId()) await abortChatRun(run)
			}
			return null
		case "continue":
			return launchToolContinuations(args.plans)
		default:
			throw new Error("Unknown job context operation")
	}
}

/** Native plans use the existing run dispatcher; newer queued input may defer admission. */
async function launchToolContinuations(plans: unknown): Promise<null> {
	if (!Array.isArray(plans)) throw new Error("Native continuation plans are unavailable")
	const failures: unknown[] = []
	for (const plan of plans as (ChatRequestBody & { sessionId: string })[]) {
		try {
			const { completion } = await startPersistentChatRun(plan)
			void completion.catch((error: unknown) => console.error("Tool failure continuation failed:", error))
		} catch (error) {
			if (error && typeof error === "object" && "code" in error && error.code === "chat_run_busy") continue
			failures.push(error)
		}
	}
	if (failures.length) throw failures[0]
	return null
}
