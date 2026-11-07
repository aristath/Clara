import { abortChatRun, getActiveOrRecentChatRun, getChatRun } from "$lib/server/chat/run-state"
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
			return {
				directory: chatStore().directory,
				notify: chatStore().notificationsEnabled,
				executionHost: executionHostIdentity,
			}
		}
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
			for (;;) {
				const target = conversationStopTarget(sessionId)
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
function conversationStopTarget(sessionId: string): StopTarget {
	const run = getActiveOrRecentChatRun(sessionId)
	return {
		runId: run?.status === "running" ? run.id : null,
		jobs: getToolJobStore()
			.sessionJobs(sessionId)
			.filter((job) => ["queued", "running", "pending"].includes(job.status))
			.map((job) => job.id),
	}
}
async function abortStopTarget(sessionId: string, target: StopTarget): Promise<void> {
	const run = getChatRun(target.runId, null)
	if (run?.sessionId !== sessionId) return
	await abortChatRun(run)
}
