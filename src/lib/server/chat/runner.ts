import type { ChatRequestBody } from "./execution"
import { observeNativeChatRun, type ChatRun } from "./run-state"
import { domainQueryAsync } from "../core/domain-client"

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
	const id = runId ?? crypto.randomUUID()
	const reply = await domainQueryAsync<Parameters<typeof observeNativeChatRun>[0]>({
		domain: "chat-execution",
		command: "start",
		id,
		body,
	})
	if (reply.error) throw Object.assign(new Error(reply.error), { code: reply.code, status: reply.status })
	const run = observeNativeChatRun(reply.result)
	run.completion ??= domainQueryAsync({ domain: "chat-execution", command: "wait", id }).then((reply) => {
		if (reply.error) throw new Error(reply.error)
	})
	return { run, completion: run.completion }
}
