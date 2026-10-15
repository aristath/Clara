import { randomUUID } from "node:crypto"
import type { ToolJobStore } from "../jobs/store"
import type { ComicPlan, ComicScene, ComicReference, ComicRequest } from "./spec"

export interface ComicTask {
	scene_id: string
	role: "visual" | "narration"
	tool: string
	args: Record<string, unknown>
	references?: ComicReference[]
	references_resolved?: boolean
	reference_assets?: { asset_id: string; label: string; kind: "image" | "video" }[]
	identity_assets?: { asset_id: string; character: string }[]
	attempt?: number
}
export interface ComicManifestScene {
	id: string
	type: ComicScene["type"]
	caption?: string
	asset_id?: string
	narration_asset_id?: string
	duration_seconds?: number
	advance: "duration" | "media_end" | "manual"
	include_audio?: boolean
}
export interface ComicRecord {
	id: string
	asset_id: string
	status: "generating" | "succeeded" | "failed" | "unknown" | "cancelled"
	plan: ComicPlan
	tasks: ComicTask[]
	scenes: ComicManifestScene[]
	completed_tasks: string[]
	profile?: Record<string, unknown>
	error?: string
	version?: 2
	request?: ComicRequest
	phase?: "planning" | "generating" | "reviewing" | "narrating" | "publishing"
	current_scene?: string
	reviews?: Record<string, { asset_id: string; accepted: boolean; reason: string; retry_prompt?: string }>
}
/** Per-job checkpoint alongside the canonical file-backed job. */
export class ComicStore {
	constructor(private jobs: ToolJobStore) {}
	get(id: string): ComicRecord | null {
		return this.jobs.readCheckpoint<ComicRecord>(id, "comic.json")
	}
	create(id: string, data: Omit<ComicRecord, "id" | "asset_id" | "status">): ComicRecord {
		const existing = this.get(id)
		if (existing) return existing
		const record: ComicRecord = { ...data, id, asset_id: randomUUID(), status: "generating" }
		this.save(record)
		return record
	}
	save(record: ComicRecord): void {
		this.jobs.saveCheckpoint(
			record.id,
			{ "comic.json": record },
			{
				phase: record.phase,
				current_scene: record.current_scene,
				total_scenes: record.scenes.length,
				accepted_scenes: Object.values(record.reviews ?? {}).filter((review) => review.accepted).length,
				failure_reason: record.error?.slice(0, 1000) ?? null,
			},
		)
	}
}
