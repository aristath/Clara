import { executeChatRun, type ChatRequestBody } from "./execution"
import { cleanupRecentChatRuns, createPersistentChatRun, type ChatRun } from "./run-state"

export { executeChatRun, type ChatRequestBody } from "./execution"
export {
	abortChatRun,
	cleanupRecentChatRuns,
	createEphemeralChatRun,
	createPersistentChatRun,
	enqueueSteer,
	getChatRun,
	getActiveOrRecentChatRun,
	getSteerableChatRun,
	hasRunningChatRun,
	streamChatRun,
	type ChatRun,
} from "./run-state"

export interface StartedChatRun {
	run: ChatRun
	completion: Promise<void>
}

/** Start the ordinary persistent-chat execution path used by every client and scheduler. */
export async function startPersistentChatRun(
	body: ChatRequestBody & { sessionId: string },
	runId?: string,
): Promise<StartedChatRun> {
	await cleanupRecentChatRuns()
	const run = await createPersistentChatRun(body.sessionId, runId, body.toolFailureIds)
	run.completion ??= run.status === "running" ? executeChatRun(run, body) : Promise.resolve()
	return { run, completion: run.completion }
}
