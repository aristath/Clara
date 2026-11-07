import type { ToolJob } from "./store"
import type { ToolResult } from "../types"
import { videoJobStatus, cancelVideo, type VideoJob } from "../../integrations/videogen"
import { completeVideo, videoOrigin, renderVideo } from "../../playbooks/video-render"
import { getToolJobStore } from "./runtime-store"

export async function pollVideoJob(job: ToolJob, signal: AbortSignal): Promise<ToolResult | null> {
	const video = job.external.find((external) => external.kind === "video")
	if (video) {
		let status = video.metadata?.receipt as VideoJob | undefined
		if (!status) {
			let observed: VideoJob | null
			try {
				observed = await videoJobStatus(video.id, signal)
			} catch (error) {
				if (signal.aborted) throw error
				return null // A transient observation failure never replays generation.
			}
			if (!observed) {
				const resumed = await renderVideo(job, signal)
				return resumed.ok ? null : resumed
			}
			status = observed
			const store = getToolJobStore()
			if (store.readCheckpoint<{ input?: unknown }>(job.id, "video-submission.json")?.input)
				store.saveCheckpoint(job.id, { "video-submission.json": { accepted: true } })
			if (["queued", "running"].includes(status.status)) return null
			const receipt = status
			// Persist worker completion before publication; storage recovery no longer owns the GPU.
			getToolJobStore().pending(
				job.id,
				job.external.map((item) =>
					item === video ? { ...item, metadata: { ...item.metadata, receipt } } : item,
				),
				job.result ?? { ok: true, text: "Video rendered; saving media.", data: { video_job_id: video.id } },
			)
		}
		return completeVideo(status, videoOrigin(job), signal)
	}
	return null
}

export async function cancelVideoJobs(job: ToolJob): Promise<void> {
	for (const external of job.external) if (external.kind === "video") await cancelVideo(external.id)
}
