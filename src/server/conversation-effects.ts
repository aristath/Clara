import {
	abortChatRun,
	getActiveOrRecentChatRun,
	getChatRun,
	hasRunningChatRun,
	runningChatSessionIds,
	clearRunHistory,
} from "$lib/server/chat/run-state"
import { getToolJobStore } from "$lib/server/tools/jobs/runtime-store"
import { executionHostIdentity } from "$lib/server/core/domain-client"
import { chatStore, chatsDirectory, FileChatStore } from "$lib/server/chat/file-store"
import { publishConversationMutation, type MutationResult } from "$lib/server/chat/mutation-engine"
import { configureVoiceListener } from "$lib/server/audio/voice-listener"
import { currentUserId } from "$lib/server/core/users"
import { emitActivity } from "$lib/server/observability/activity"

/** Remaining model and service callbacks use the shared native owners. */
export async function conversationEffect(action: string, args: Record<string, unknown>): Promise<unknown> {
	const sessionId = args.sessionId as string
	switch (action) {
		case "conversationAutonomyTimers": {
			const { reloadAutonomyTimers } = await import("$lib/server/autonomy/service")
			await reloadAutonomyTimers()
			return null
		}
		case "conversationContext": {
			chatStore().recoverPending()
			const run = typeof args.sessionId === "string" ? getChatRun(null, args.sessionId) : undefined
			return {
				directory: chatStore().directory,
				notify: chatStore().notificationsEnabled,
				executionHost: executionHostIdentity,
				...(typeof args.sessionId === "string"
					? {
							run: run
								? {
										id: run.id,
										status: run.status,
										createdAt: run.createdAt,
										assistantMessageId: run.assistantMessageId,
										aborted: run.abort.signal.aborted,
									}
								: null,
						}
					: {}),
				running: runningChatSessionIds(),
			}
		}
		case "conversationRunState":
			return hasRunningChatRun(sessionId)
		case "conversationChanges": {
			const fields = args.fields as Record<string, unknown>
			// This is a transport/subscription facade; its mutations still use
			// the same native owner. Keep explicit operator/test store scopes.
			const files =
				typeof fields.directory === "string" &&
				(fields.directory !== chatsDirectory() || fields.updateReadState === false)
					? new FileChatStore(fields.directory, currentUserId(), fields.updateReadState !== false)
					: chatStore()
			const result = args.result as MutationResult<unknown>
			if (files.notificationsEnabled)
				for (const id of result.readUpdated ?? [])
					await emitActivity({ type: "chat.read-state.updated", userId: files.userId, sessionId: id })
			publishConversationMutation(files, fields, { ...result, readUpdated: [] })
			return null
		}
		case "conversationStop":
			if (args.capture === true) return conversationStopTarget(sessionId)
			if (args.wait !== true) {
				const target = args.target as StopTarget
				await abortStopTarget(sessionId, target, true)
				cancelConversationJobs(target.jobs)
				return null
			}
			for (;;) {
				const target = conversationStopTarget(sessionId, true)
				await abortStopTarget(sessionId, target)
				const jobs = target.jobs
				if (!jobs.length) return null
				const { cancelToolJob, waitForToolJob } = await import("$lib/server/tools/jobs/service")
				await Promise.all(
					jobs.map(async (id) => {
						const job = await cancelToolJob(id)
						if (["queued", "running", "pending"].includes(job.status)) await waitForToolJob(id)
					}),
				)
			}
		case "conversationVoice":
			await configureVoiceListener()
			return null
		case "conversationReadChanged":
			await emitActivity({ type: "chat.read-state.updated", userId: currentUserId(), sessionId })
			return null
	}
	throw new Error("Unknown conversation execution callback")
}

interface StopTarget {
	runId: string | null
	jobs: string[]
}
function conversationStopTarget(sessionId: string, includeRunJobs = false): StopTarget {
	const run = getActiveOrRecentChatRun(sessionId)
	return {
		runId: run?.status === "running" ? run.id : null,
		jobs: getToolJobStore()
			.sessionJobs(sessionId)
			.filter(
				(job) =>
					["queued", "running", "pending"].includes(job.status) &&
					(includeRunJobs || run?.status !== "running" || job.owner.runId !== run.id),
			)
			.map((job) => job.id),
	}
}
async function abortStopTarget(sessionId: string, target: StopTarget, cleared = false): Promise<void> {
	const run = getChatRun(target.runId, null)
	if (run?.sessionId !== sessionId) return
	if (cleared) await clearRunHistory(run)
	await abortChatRun(run)
}
function cancelConversationJobs(ids: string[]): void {
	if (!ids.length) return
	void import("$lib/server/tools/jobs/service")
		.then(({ cancelToolJob }) => Promise.all(ids.map((id) => cancelToolJob(id))))
		.catch((error: unknown) => console.error("Conversation job cancellation failed:", error))
}
