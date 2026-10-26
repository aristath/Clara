import { chatStore } from "./file-store"
import { queuedRecords } from "./queue-store"
import { getChatRunRecord } from "../observability/chat-run-history"
import { normalizeContent, imagePartFromAsset, type MessagePart, type ToolCallPart } from "@clara/shared"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { getChatRun, emitRunParts } from "./run-state"
import { getAsset } from "./assets"
import { toolResultToText } from "../tools/types"
import type { ToolJobMetadata } from "../tools/jobs/store"
import { existingToolJobExecutor } from "../tools/jobs/service"
import { emitActivity, emitTransientActivity } from "../observability/activity"
import { currentUserId } from "../core/users"
import { actionNeedsResult } from "../shortcodes/continuation"

/** Durable, idempotent projection; shortcode recipes can opt into a result continuation. */
// eslint-disable-next-line @typescript-eslint/require-await -- Callers retain the asynchronous operation contract.
export async function deliverToolJob(job: ToolJobMetadata): Promise<boolean> {
	if (!job.owner.sessionId || !job.owner.messageId) {
		if (!job.owner.sessionId && job.owner.runId.startsWith("media-library:")) {
			const result = getToolJobStore().getResult(job.id)
			emitTransientActivity({
				type: "media.creation.completed",
				userId: currentUserId(),
				status: job.status,
				message: result?.ok === false ? result.text.slice(0, 1000) : "Media created.",
				assetIds: (result?.attachments ?? []).filter((ref) => !ref.speech).map((ref) => ref.assetId),
			})
		}
		return true
	}
	const row = chatStore()
		.messages(job.owner.sessionId, { includeStreaming: true })
		.find((message) => message.id === job.owner.messageId)
	if (!row) return true // The originating message was deliberately removed.
	const content = normalizeContent(row.content)
	const origin = content.parts.find((p): p is ToolCallPart => p.type === "tool_call" && p.id === job.callId)
	const resume = () => {
		if (job.mode !== "async" || !origin?.shortcode || job.status !== "succeeded") return
		if (
			getChatRun(job.owner.runId, job.owner.sessionId ?? null)?.status === "cancelled" ||
			getChatRunRecord(job.owner.runId, true)?.status === "cancelled"
		)
			return
		if (actionNeedsResult(origin.name, origin.shortcode.continue_on_result))
			existingToolJobExecutor()?.store.enqueueResume(job.id)
	}
	const completionId = job.mode === "async" ? `job-result:${job.id}` : job.callId
	if (content.parts.some((p) => p.type === "tool_result" && p.id === completionId)) {
		if (job.mode === "wait") queueOrphanedWaitContinuation(job)
		resume()
		return true
	}
	const acknowledged = content.parts.some((p) => p.type === "tool_result" && p.id === job.callId)
	const run = getChatRun(job.owner.runId, job.owner.sessionId)
	if (!acknowledged && row.state === "streaming" && run?.status === "running") return false
	if (job.mode === "wait" && run?.status === "running") return false
	// Deferred or already-projected jobs do not need their potentially large result body.
	const result = getToolJobStore().getResult(job.id)
	const text = result ? toolResultToText(result) : `Tool job ${job.status}.`
	const parts: MessagePart[] = [
		{
			type: "tool_result",
			id: completionId,
			name: job.name,
			result: job.mode === "async" ? `Background job ${job.id} ${job.status}.\n${text}` : text,
			isError: job.status === "failed" || job.status === "unknown",
			...(origin?.shortcode
				? {
						shortcode: {
							name: origin.shortcode.name,
							callId: job.callId,
							status:
								job.status === "succeeded"
									? ("completed" as const)
									: job.status === "cancelled"
										? ("cancelled" as const)
										: job.status === "unknown"
											? ("unknown" as const)
											: ("failed" as const),
							jobId: job.id,
						},
					}
				: {}),
		},
	]
	for (const ref of result?.attachments ?? []) {
		if (
			content.parts.some(
				(p) =>
					(p.type === "image" || p.type === "audio" || p.type === "video") &&
					p.assetId === ref.assetId &&
					(ref.filename === undefined || p.filename === ref.filename) &&
					(ref.alt === undefined || ("alt" in p && p.alt === ref.alt)),
			)
		)
			continue
		const asset = getAsset(ref.assetId)
		if (!asset) throw new Error(`Saved asset ${ref.assetId} is temporarily unavailable`)
		if (asset.mimeType.startsWith("image/"))
			parts.push({
				...imagePartFromAsset(asset, { source: "tool" }),
				alt: ref.alt,
				filename: ref.filename ?? asset.filename,
			})
		else if (asset.mimeType.startsWith("video/"))
			parts.push({
				...imagePartFromAsset(asset, { source: "tool" }),
				type: "video",
				alt: ref.alt,
				filename: ref.filename ?? asset.filename,
			})
		else if (asset.mimeType.startsWith("audio/"))
			parts.push({
				type: "audio",
				assetId: asset.id,
				filename: ref.filename ?? asset.filename,
				mimeType: asset.mimeType,
				url: asset.url,
				sizeBytes: asset.sizeBytes,
				transcript: ref.transcript,
				source: "tool",
			})
	}
	if (run?.status === "running" && run.assistantMessageId === job.owner.messageId)
		emitRunParts(run, parts as Parameters<typeof emitRunParts>[1])
	else {
		let updated = false
		chatStore().updateMessage(job.owner.sessionId, job.owner.messageId, (message) => {
			if (message.content.parts.some((part) => part.type === "tool_result" && part.id === completionId)) return
			message.content = normalizeContent(message.content)
			message.content.parts.push(...parts)
			updated = true
		})
		if (updated)
			emitActivity({
				type: "chat.message.updated",
				userId: currentUserId(),
				sessionId: job.owner.sessionId,
				messageId: job.owner.messageId,
				runId: job.owner.runId,
			})
	}
	if (job.mode === "wait") queueOrphanedWaitContinuation(job)
	resume()
	return true
}

function queueOrphanedWaitContinuation(job: ToolJobMetadata): void {
	if (!job.owner.sessionId || job.status === "cancelled") return
	// Queue recovery already supplied this result directly to its resumed run.
	const resumed = queuedRecords().some(
		(row) =>
			row.session_id === job.owner.sessionId &&
			row.run_id !== job.owner.runId &&
			((JSON.parse(row.options) as { resumeJobIds?: string[] }).resumeJobIds ?? []).includes(job.id),
	)
	if (resumed) return
	const record = getChatRunRecord(job.owner.runId, true)
	if (record?.status === "interrupted" || record?.status === "error")
		existingToolJobExecutor()?.store.enqueueResume(job.id)
}
