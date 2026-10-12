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
/** Per-user storage: immutable recipe and task arguments, durable partial outputs. */
export class ComicStore {
	constructor(private jobs: ToolJobStore) {
		jobs.db.exec(`CREATE TABLE IF NOT EXISTS comic_strips (
			id TEXT PRIMARY KEY REFERENCES tool_jobs(id), record TEXT NOT NULL,
			created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
		)`)
	}
	get(id: string): ComicRecord | null {
		const row = this.jobs.db.prepare("SELECT record FROM comic_strips WHERE id=?").get(id) as
			| { record: string }
			| undefined
		return row ? (JSON.parse(row.record) as ComicRecord) : null
	}
	create(id: string, data: Omit<ComicRecord, "id" | "asset_id" | "status">): ComicRecord {
		const existing = this.get(id)
		if (existing) return existing
		const record: ComicRecord = { ...data, id, asset_id: randomUUID(), status: "generating" }
		this.jobs.db
			.prepare("INSERT INTO comic_strips(id,record,created_at,updated_at) VALUES(?,?,?,?)")
			.run(id, JSON.stringify(record), Date.now(), Date.now())
		return record
	}
	save(record: ComicRecord): void {
		this.jobs.db
			.prepare("UPDATE comic_strips SET record=?, updated_at=? WHERE id=?")
			.run(JSON.stringify(record), Date.now(), record.id)
	}
}
