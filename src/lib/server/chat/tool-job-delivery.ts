import { normalizeContent, serializeContent, imagePartFromAsset, type MessagePart } from "@clara/shared"
import { getSessionsHandle } from "../core/user-db"
import { getChatRun, emitRunParts } from "./run-state"
import { getAsset } from "./assets"
import { toolResultToText, type ToolResult } from "../tools/types"
import { materializeToolResult } from "./tool-result-files"
import type { ToolJobMetadata } from "../tools/jobs/store"
import { existingToolJobExecutor } from "../tools/jobs/service"
import { emitActivity } from "../observability/activity"
import { currentUserId } from "../core/users"

/** Durable, idempotent transcript projection; never resumes the model on success. */
export async function deliverToolJob(job: ToolJobMetadata): Promise<boolean> {
	if (!job.owner.sessionId || !job.owner.messageId) return true
	const handle = getSessionsHandle()
	const row = handle.db
		.prepare("SELECT content, state FROM messages WHERE id = ? AND session_id = ?")
		.get(job.owner.messageId, job.owner.sessionId) as { content: string; state: string } | undefined
	if (!row) return true // The originating message was deliberately removed.
	const content = normalizeContent(row.content)
	const completionId = job.mode === "async" ? `job-result:${job.id}` : job.callId
	if (content.parts.some((p) => p.type === "tool_result" && p.id === completionId)) {
		if (job.mode === "wait") queueOrphanedWaitContinuation(job)
		return true
	}
	const acknowledged = content.parts.some((p) => p.type === "tool_result" && p.id === job.callId)
	const run = getChatRun(job.owner.runId, job.owner.sessionId)
	if (!acknowledged && row.state === "streaming" && run?.status === "running") return false
	if (job.mode === "wait" && run?.status === "running") return false
	// Deferred or already-projected jobs do not need their potentially large result body.
	const saved = handle.db.prepare("SELECT result FROM tool_jobs WHERE id = ?").get(job.id) as
		| { result: string | null }
		| undefined
	const result = saved?.result ? (JSON.parse(saved.result) as ToolResult) : null
	let text = result ? toolResultToText(result) : `Tool job ${job.status}.`
	text = (
		await materializeToolResult({
			sessionId: job.owner.sessionId,
			messageId: job.owner.messageId,
			toolCallId: completionId,
			result: text,
			resultId: `job:${job.id}:result`,
			resultUpdatedAt: job.updatedAt,
		})
	).contextResult
	const parts: MessagePart[] = [
		{
			type: "tool_result",
			id: completionId,
			name: job.name,
			result: job.mode === "async" ? `Background job ${job.id} ${job.status}.\n${text}` : text,
			isError: job.status === "failed" || job.status === "unknown",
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
		const updated = handle.db.transaction(() => {
			// Re-read after asynchronous materialization so another result delivery
			// cannot be overwritten by an older message snapshot.
			const fresh = handle.db.prepare("SELECT content FROM messages WHERE id = ?").get(job.owner.messageId) as
				| { content: string }
				| undefined
			if (!fresh) return false
			const next = normalizeContent(fresh.content)
			if (next.parts.some((p) => p.type === "tool_result" && p.id === completionId)) return false
			next.parts.push(...parts)
			handle.stmts.updateMessageContent.run(serializeContent(next), job.owner.messageId)
			handle.stmts.bumpSession.run(Date.now(), job.owner.sessionId)
			return true
		})()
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
	return true
}

function queueOrphanedWaitContinuation(job: ToolJobMetadata): void {
	if (!job.owner.sessionId || job.status === "cancelled") return
	// Queue recovery already supplied this result directly to its resumed run.
	const resumed = getSessionsHandle()
		.db.prepare(
			"SELECT 1 FROM chat_message_queue q, json_each(q.options, '$.resumeJobIds') j WHERE q.session_id = ? AND q.run_id != ? AND j.value = ? LIMIT 1",
		)
		.get(job.owner.sessionId, job.owner.runId, job.id)
	if (resumed) return
	const record = getSessionsHandle()
		.db.prepare("SELECT status FROM chat_run_records WHERE id = ?")
		.get(job.owner.runId) as { status: string } | undefined
	if (record?.status === "interrupted" || record?.status === "error")
		existingToolJobExecutor()?.store.enqueueResume(job.id)
}
