import { join } from "node:path"
import { createHash } from "node:crypto"

export interface ToolCheckpointRecord {
	session_id: string
	job_ids: string[]
	created_at: number
	presented: boolean
	versions?: Record<string, number[]>
}
export function checkpointRecordPath(id: string, root: string): string {
	if (!/^checkpoint:[a-f0-9]{64}$/.test(id)) throw new Error("Invalid checkpoint ID")
	return join(root, ".recovery", `${id.slice(11)}.json`)
}
export function consumedJobPath(id: string, root: string): string {
	return join(root, ".recovery", "jobs", `${createHash("sha256").update(id).digest("hex")}.json`)
}
export function toolResultRecordPath(id: string, root: string): string {
	if (!/^[a-zA-Z0-9_-]{1,180}$/.test(id)) throw new Error("Invalid tool result ID")
	return join(root, ".results", `${id}.json`)
}
