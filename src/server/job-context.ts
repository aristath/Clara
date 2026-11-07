import { currentUserId } from "$lib/server/core/users"
import { chatStore } from "$lib/server/chat/file-store"
import { abortChatRun, getChatRun, runningChatSessionIds } from "$lib/server/chat/run-state"
import { startChatMessageQueue } from "$lib/server/chat/message-queue"
import { dispatchToolFailures } from "$lib/server/chat/tool-job-failures"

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
			await dispatchToolFailures()
			return null
		default:
			throw new Error("Unknown job context operation")
	}
}
