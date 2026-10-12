import { errorMessage } from "@clara/shared"
import type { ToolJob, ToolJobStore } from "../jobs/store"
import { terminalJobStatuses } from "../jobs/store"
import { executionResources } from "../execution-policy"
import type { ToolResult } from "../types"
import { parseComicPlan, type ComicPlan } from "./spec"
import { ComicStore, type ComicRecord, type ComicTask } from "./store"

export interface ComicBackend {
	compile(this: void, plan: ComicPlan): Promise<Omit<ComicRecord, "id" | "asset_id" | "status">>
	resolve(this: void, record: ComicRecord, task: ComicTask, signal: AbortSignal): Promise<Record<string, unknown>>
	inspect(
		this: void,
		id: string,
		kind: "picture" | "animation" | "narration",
	): Promise<{ asset_id: string; duration_seconds?: number; include_audio?: boolean }>
	publish(this: void, record: ComicRecord): Promise<ToolResult>
}
export class ComicCoordinator {
	readonly strips: ComicStore
	constructor(
		private jobs: ToolJobStore,
		private backend: ComicBackend,
	) {
		this.strips = new ComicStore(jobs)
	}
	async start(job: ToolJob): Promise<ToolResult> {
		if (!this.strips.get(job.id)) this.strips.create(job.id, await this.backend.compile(parseComicPlan(job.args)))
		return { ok: true, text: "Comic strip accepted.", data: { comic_strip_id: job.id } }
	}
	async poll(job: ToolJob, signal: AbortSignal): Promise<ToolResult | null> {
		const record = this.strips.get(job.id)
		if (!record)
			return {
				ok: false,
				text: "Comic strip checkpoint is missing; do not repeat accepted media jobs.",
				data: { outcomeUnknown: true },
			}
		if (record.status !== "generating")
			return record.status === "succeeded" ? this.backend.publish(record) : this.failure(record)
		if (job.cancelRequested) {
			if (this.jobs.children(job.id).some((child) => !terminalJobStatuses.includes(child.status))) return null
			record.status = "cancelled"
			this.strips.save(record)
			return this.failure(record)
		}
		try {
			for (const task of record.tasks) {
				signal.throwIfAborted()
				const key = `scene:${task.scene_id}:${task.role}`
				if (record.completed_tasks.includes(key)) continue
				const child = this.jobs.children(job.id).find((item) => item.callId === key)
				if (!child) {
					if (task.references?.length && !task.references_resolved) {
						task.args = await this.backend.resolve(record, task, signal)
						task.references_resolved = true
						this.strips.save(record)
					}
					signal.throwIfAborted()
					this.jobs.create({
						name: task.tool,
						args: task.args,
						callId: key,
						mode: "wait",
						owner: { ...job.owner, runId: job.id, parentJobId: job.id, messageId: undefined },
						resources: executionResources(task.tool, task.args, job.owner.userId),
						dependencies: [],
					})
					this.progress(record)
					return null
				}
				if (!terminalJobStatuses.includes(child.status)) {
					this.progress(record)
					return null
				}
				if (child.status !== "succeeded" || !child.result?.ok) {
					record.status =
						child.status === "unknown" ? "unknown" : child.status === "cancelled" ? "cancelled" : "failed"
					record.error = `${task.scene_id} ${task.role}: ${child.result?.text ?? child.status}`
					this.strips.save(record)
					return this.failure(record)
				}
				const assetId = child.result.attachments?.[0]?.assetId ?? child.result.data?.asset_id
				if (typeof assetId !== "string")
					throw new Error(`Scene ${task.scene_id} has no saved ${task.role} asset; do not regenerate it`)
				const scene = record.scenes.find((item) => item.id === task.scene_id)!
				if (task.role === "visual") scene.asset_id = assetId
				else scene.narration_asset_id = assetId
				this.strips.save(record)
				const asset = await this.backend.inspect(assetId, task.role === "narration" ? "narration" : scene.type)
				if (task.role === "visual") {
					scene.asset_id = assetId
					if (scene.type === "animation") scene.include_audio = asset.include_audio
				} else scene.narration_asset_id = assetId
				if (asset.duration_seconds)
					scene.duration_seconds = Math.max(scene.duration_seconds ?? 0, asset.duration_seconds)
				record.completed_tasks.push(key)
				this.strips.save(record)
			}
			const result = await this.backend.publish(record)
			record.status = "succeeded"
			this.strips.save(record)
			return result
		} catch (error) {
			if (signal.aborted) throw error
			record.status = "failed"
			record.error = errorMessage(error)
			this.strips.save(record)
			return this.failure(record)
		}
	}
	private progress(record: ComicRecord) {
		this.jobs.progress(record.id, {
			ok: true,
			text: "Comic strip generation is running.",
			data: {
				comic_strip_id: record.id,
				completed: record.completed_tasks.length,
				total: record.tasks.length,
				scenes: record.scenes,
			},
		})
	}
	private failure(record: ComicRecord): ToolResult {
		return {
			ok: false,
			text: `Comic strip ${record.status}. Completed assets are retained. ${record.error ?? ""}`,
			data: {
				comic_strip_id: record.id,
				cancelled: record.status === "cancelled",
				outcomeUnknown: record.status === "unknown",
				scenes: record.scenes,
				recovery_tool: "comic_strip_get",
			},
		}
	}
}
