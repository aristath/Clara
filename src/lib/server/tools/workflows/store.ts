import type { Database } from "better-sqlite3"
import type { JobStatus } from "../jobs/store"
import type { ToolResult } from "../types"

export interface Iteration {
	index: number
	status: JobStatus
	childId: string | null
	sessionId: string | null
	queueId: number | null
	result: ToolResult | null
	updatedAt: number
}
interface Row {
	iteration: number
	status: JobStatus
	child_id: string | null
	session_id: string | null
	queue_id: number | null
	result: string | null
	updated_at: number
}
export class WorkflowStore {
	constructor(readonly db: Database) {
		db.exec(`CREATE TABLE IF NOT EXISTS workflow_iterations (
			job_id TEXT NOT NULL, iteration INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'queued',
			child_id TEXT, session_id TEXT, queue_id INTEGER, result TEXT, updated_at INTEGER NOT NULL,
			PRIMARY KEY(job_id, iteration), FOREIGN KEY(job_id) REFERENCES tool_jobs(id)
		)`)
	}
	count(jobId: string): number {
		return (
			this.db.prepare("SELECT count(*) AS count FROM workflow_iterations WHERE job_id=?").get(jobId) as {
				count: number
			}
		).count
	}
	list(jobId: string, offset = 0, limit = -1): Iteration[] {
		const rows = this.db
			.prepare("SELECT * FROM workflow_iterations WHERE job_id=? ORDER BY iteration LIMIT ? OFFSET ?")
			.all(jobId, limit, offset) as Row[]
		return rows.map((row) => ({
			index: row.iteration,
			status: row.status,
			childId: row.child_id,
			sessionId: row.session_id,
			queueId: row.queue_id,
			result: row.result ? (JSON.parse(row.result) as ToolResult) : null,
			updatedAt: row.updated_at,
		}))
	}
	/** Model-facing pages avoid loading complete large iteration blobs. */
	contextPage(jobId: string, offset: number, limit: number): Iteration[] {
		const rows = this.db
			.prepare(
				`SELECT iteration, status, child_id, session_id, queue_id, updated_at,
			CASE WHEN length(result)>512 THEN json_object('ok', json(CASE WHEN json_extract(result,'$.ok') THEN 'true' ELSE 'false' END),
			 'text', substr(json_extract(result,'$.text'),1,64),
			 'data', json_object('output_omitted', json('true'), 'result_id', 'loop:' || job_id || ':' || iteration || ':result')) ELSE result END AS result
			FROM workflow_iterations WHERE job_id=? ORDER BY iteration LIMIT ? OFFSET ?`,
			)
			.all(jobId, limit, offset) as Row[]
		return rows.map((row) => ({
			index: row.iteration,
			status: row.status,
			childId: row.child_id,
			sessionId: row.session_id,
			queueId: row.queue_id,
			updatedAt: row.updated_at,
			result: row.result ? (JSON.parse(row.result) as ToolResult) : null,
		}))
	}
	ensure(jobId: string, index: number): void {
		this.db
			.prepare("INSERT OR IGNORE INTO workflow_iterations(job_id, iteration, updated_at) VALUES(?,?,?)")
			.run(jobId, index, Date.now())
	}
	link(jobId: string, index: number, link: { childId?: string; sessionId?: string; queueId?: number }): void {
		this.db
			.prepare(
				"UPDATE workflow_iterations SET status='running', child_id=?, session_id=?, queue_id=?, updated_at=? WHERE job_id=? AND iteration=? AND status='queued'",
			)
			.run(link.childId ?? null, link.sessionId ?? null, link.queueId ?? null, Date.now(), jobId, index)
	}
	finish(jobId: string, index: number, status: JobStatus, result: ToolResult): void {
		this.db
			.prepare(
				"UPDATE workflow_iterations SET status=?, result=?, updated_at=? WHERE job_id=? AND iteration=? AND status IN ('queued','running')",
			)
			.run(status, JSON.stringify(result), Date.now(), jobId, index)
	}
}
