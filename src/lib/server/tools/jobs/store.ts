import { randomUUID } from "node:crypto"
import type { Database } from "better-sqlite3"
import type { ToolPermissionProfileId } from "$lib/types/settings"
import type { ExecutionMode } from "../execution-policy"
import type { ToolResult } from "../types"

export type JobStatus = "queued" | "running" | "pending" | "succeeded" | "failed" | "cancelled" | "unknown"
export const terminalJobStatuses: JobStatus[] = ["succeeded", "failed", "cancelled", "unknown"]
export interface JobOwner {
	userId: string
	goalId?: string
	parentJobId?: string
	parentIteration?: number
	sessionId?: string
	runId: string
	messageId?: number
	profile?: ToolPermissionProfileId
	workspace: string
	continuation?: { agentId?: string; skillId?: string; temperature?: number; maxTokens?: number }
}
export interface ExternalJob {
	kind:
		| "phone"
		| "phone_notification"
		| "himalaya"
		| "sentinel_run"
		| "sentinel_research"
		| "workflow"
		| "video"
		| "comic_strip"
	id: string
	metadata?: Record<string, unknown>
}
export interface ToolJob {
	id: string
	callId: string
	name: string
	args: Record<string, unknown>
	mode: ExecutionMode
	owner: JobOwner
	resources: string[]
	dependencies: string[]
	status: JobStatus
	result: ToolResult | null
	external: ExternalJob[]
	createdAt: number
	updatedAt: number
	deliveredAt: number | null
	cancelRequested?: boolean
}
/** Scheduling and ownership checks never need argument or result bodies. */
export type ToolJobMetadata = Omit<ToolJob, "args" | "result">

interface JobRow {
	id: string
	call_id: string
	name: string
	args: string
	mode: ExecutionMode
	owner: string
	resources: string
	dependencies: string
	status: JobStatus
	result: string | null
	external: string
	created_at: number
	updated_at: number
	delivered_at: number | null
	cancel_requested: number
}
export interface FailureEvent {
	id: number
	jobId: string
	sessionId: string
	runId: string | null
	kind: "failure" | "resume"
}

type JobMetadataRow = Omit<JobRow, "args" | "result">
const JOB_METADATA_COLUMNS =
	"id, call_id, name, mode, owner, resources, dependencies, status, external, created_at, updated_at, delivered_at, cancel_requested"

function metadataView(row: JobMetadataRow): ToolJobMetadata {
	return {
		id: row.id,
		callId: row.call_id,
		name: row.name,
		mode: row.mode,
		owner: JSON.parse(row.owner) as JobOwner,
		resources: JSON.parse(row.resources) as string[],
		dependencies: JSON.parse(row.dependencies) as string[],
		status: row.status,
		external: JSON.parse(row.external) as ExternalJob[],
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		deliveredAt: row.delivered_at,
		cancelRequested: row.cancel_requested === 1,
	}
}

function view(row: JobRow): ToolJob {
	return {
		...metadataView(row),
		args: JSON.parse(row.args) as ToolJob["args"],
		result: row.result ? (JSON.parse(row.result) as ToolResult) : null,
	}
}

/** Each user's existing SQLite database owns the job ledger and failure outbox. */
export class ToolJobStore {
	constructor(readonly db: Database) {
		db.exec(`
			CREATE TABLE IF NOT EXISTS tool_jobs (
				id TEXT PRIMARY KEY, call_key TEXT NOT NULL UNIQUE, call_id TEXT NOT NULL,
				name TEXT NOT NULL, args TEXT NOT NULL, mode TEXT NOT NULL,
				owner TEXT NOT NULL, resources TEXT NOT NULL, dependencies TEXT NOT NULL,
				status TEXT NOT NULL DEFAULT 'queued', result TEXT,
				external TEXT NOT NULL DEFAULT '[]',
				created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, delivered_at INTEGER,
				cancel_requested INTEGER NOT NULL DEFAULT 0
			);
			CREATE INDEX IF NOT EXISTS tool_jobs_status ON tool_jobs(status, created_at);
			CREATE INDEX IF NOT EXISTS tool_jobs_undelivered ON tool_jobs(delivered_at) WHERE delivered_at IS NULL;
			CREATE INDEX IF NOT EXISTS tool_jobs_parent ON tool_jobs(json_extract(owner, '$.parentJobId'));
			CREATE TABLE IF NOT EXISTS tool_job_failures (
				id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL UNIQUE,
				session_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued',
				run_id TEXT, created_at INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT 'failure',
				attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0
			);
		`)
		const jobCols = db.prepare("PRAGMA table_info(tool_jobs)").all() as { name: string }[]
		if (!jobCols.some((c) => c.name === "cancel_requested"))
			db.exec("ALTER TABLE tool_jobs ADD COLUMN cancel_requested INTEGER NOT NULL DEFAULT 0")
		const cols = db.prepare("PRAGMA table_info(tool_job_failures)").all() as { name: string }[]
		for (const [name, sql] of [
			["kind", "TEXT NOT NULL DEFAULT 'failure'"],
			["attempts", "INTEGER NOT NULL DEFAULT 0"],
			["next_attempt_at", "INTEGER NOT NULL DEFAULT 0"],
		])
			if (!cols.some((c) => c.name === name)) db.exec(`ALTER TABLE tool_job_failures ADD COLUMN ${name} ${sql}`)
	}
	get(id: string): ToolJob | null {
		const row = this.db.prepare("SELECT * FROM tool_jobs WHERE id = ?").get(id) as JobRow | undefined
		return row ? view(row) : null
	}
	getMetadata(id: string): ToolJobMetadata | null {
		const row = this.db.prepare(`SELECT ${JOB_METADATA_COLUMNS} FROM tool_jobs WHERE id = ?`).get(id) as
			| JobMetadataRow
			| undefined
		return row ? metadataView(row) : null
	}
	listMetadata(statuses?: JobStatus[]): ToolJobMetadata[] {
		if (statuses?.length === 0) return []
		const where = statuses ? ` WHERE status IN (${statuses.map(() => "?").join(",")})` : ""
		const rows = this.db
			.prepare(`SELECT ${JOB_METADATA_COLUMNS} FROM tool_jobs${where} ORDER BY rowid`)
			.all(...(statuses ?? [])) as JobMetadataRow[]
		return rows.map(metadataView)
	}
	/** Restart and retry admission needs identities/statuses, never full result blobs. */
	recoveryJobs(runId: string, sessionId: string): Pick<ToolJob, "id" | "mode" | "status" | "owner">[] {
		const rows = this.db
			.prepare(
				"SELECT id, mode, status, owner FROM tool_jobs WHERE json_extract(owner,'$.runId')=? AND json_extract(owner,'$.sessionId')=? ORDER BY rowid",
			)
			.all(runId, sessionId) as { id: string; mode: ToolJob["mode"]; status: JobStatus; owner: string }[]
		return rows.map((row) => ({ ...row, owner: JSON.parse(row.owner) as JobOwner }))
	}
	recoveryStatus(id: string): Pick<ToolJob, "mode" | "status"> | undefined {
		return this.db.prepare("SELECT mode, status FROM tool_jobs WHERE id=?").get(id) as
			| Pick<ToolJob, "mode" | "status">
			| undefined
	}
	list(statuses?: JobStatus[]): ToolJob[] {
		const rows = statuses
			? this.db
					.prepare(
						`SELECT * FROM tool_jobs WHERE status IN (${statuses.map(() => "?").join(",")}) ORDER BY rowid`,
					)
					.all(...statuses)
			: this.db.prepare("SELECT * FROM tool_jobs ORDER BY rowid").all()
		return (rows as JobRow[]).map(view)
	}
	children(parentId: string, sessionId?: string, iteration?: number): ToolJob[] {
		const filters = ["json_extract(owner, '$.parentJobId') = ?"]
		const values: (string | number)[] = [parentId]
		if (sessionId) {
			filters.push("json_extract(owner, '$.sessionId') = ?")
			values.push(sessionId)
		}
		if (iteration !== undefined) {
			filters.push("json_extract(owner, '$.parentIteration') = ?")
			values.push(iteration)
		}
		const rows = this.db
			.prepare(`SELECT * FROM tool_jobs WHERE ${filters.join(" AND ")} ORDER BY rowid`)
			.all(...values) as JobRow[]
		return rows.map(view)
	}
	create(
		input: Omit<ToolJob, "id" | "status" | "result" | "external" | "createdAt" | "updatedAt" | "deliveredAt">,
	): ToolJob {
		return this.db.transaction(() => {
			for (const dependency of input.dependencies) this.assertNotAncestor(input.owner.parentJobId, dependency)
			const key = `${input.owner.runId}:${input.callId}`
			const old = this.db.prepare("SELECT * FROM tool_jobs WHERE call_key = ?").get(key) as JobRow | undefined
			if (old) {
				if (old.name !== input.name || old.args !== JSON.stringify(input.args))
					throw new Error("Tool-call ID reused for different arguments")
				return view(old)
			}
			for (const id of input.dependencies)
				if (!this.recoveryStatus(id)) throw new Error(`Unknown prerequisite job ${id}`)
			const id = randomUUID(),
				now = Date.now()
			this.db
				.prepare(
					`INSERT INTO tool_jobs
				(id, call_key, call_id, name, args, mode, owner, resources, dependencies, created_at, updated_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					id,
					key,
					input.callId,
					input.name,
					JSON.stringify(input.args),
					input.mode,
					JSON.stringify(input.owner),
					JSON.stringify(input.resources),
					JSON.stringify(input.dependencies),
					now,
					now,
				)
			return this.get(id)!
		})()
	}
	assertNotAncestor(parentId: string | undefined, target: unknown): void {
		let ancestor = parentId ? this.getMetadata(parentId) : null
		const seen = new Set<string>()
		while (ancestor && !seen.has(ancestor.id)) {
			if (ancestor.id === target) throw new Error("A child job cannot wait for or cancel its own ancestor job")
			seen.add(ancestor.id)
			ancestor = ancestor.owner.parentJobId ? this.getMetadata(ancestor.owner.parentJobId) : null
		}
	}
	claim(id: string): boolean {
		return (
			this.db
				.prepare("UPDATE tool_jobs SET status = 'running', updated_at = ? WHERE id = ? AND status = 'queued'")
				.run(Date.now(), id).changes > 0
		)
	}
	requestCancellation(id: string): void {
		this.db.prepare("UPDATE tool_jobs SET cancel_requested = 1, updated_at = ? WHERE id = ?").run(Date.now(), id)
	}
	requeue(id: string): void {
		this.db
			.prepare("UPDATE tool_jobs SET status='queued', updated_at=? WHERE id=? AND status='running'")
			.run(Date.now(), id)
	}
	progress(id: string, result: ToolResult): void {
		this.db
			.prepare("UPDATE tool_jobs SET result=?, updated_at=? WHERE id=? AND status IN ('running','pending')")
			.run(JSON.stringify(result), Date.now(), id)
	}
	pending(id: string, external: ExternalJob[], result: ToolResult): void {
		this.db
			.prepare(
				"UPDATE tool_jobs SET status = 'pending', external = ?, result = ?, updated_at = ? WHERE id = ? AND status = 'running'",
			)
			.run(JSON.stringify(external), JSON.stringify(result), Date.now(), id)
	}
	finish(
		id: string,
		status: Extract<JobStatus, "succeeded" | "failed" | "cancelled" | "unknown">,
		result: ToolResult,
	): ToolJob {
		return this.db.transaction(() => {
			const job = this.getMetadata(id)
			if (!job) throw new Error("Tool job not found")
			if (terminalJobStatuses.includes(job.status)) return this.get(id)!
			this.db
				.prepare("UPDATE tool_jobs SET status = ?, result = ?, updated_at = ? WHERE id = ?")
				.run(status, JSON.stringify(result), Date.now(), id)
			if (job.mode === "async" && job.owner.sessionId && (status === "failed" || status === "unknown"))
				this.db
					.prepare("INSERT OR IGNORE INTO tool_job_failures(job_id, session_id, created_at) VALUES (?, ?, ?)")
					.run(id, job.owner.sessionId, Date.now())
			return this.get(id)!
		})()
	}
	undelivered(): ToolJobMetadata[] {
		const rows = this.db
			.prepare(
				`SELECT ${JOB_METADATA_COLUMNS} FROM tool_jobs WHERE delivered_at IS NULL AND status IN (${terminalJobStatuses.map(() => "?").join(",")}) ORDER BY rowid`,
			)
			.all(...terminalJobStatuses) as JobMetadataRow[]
		return rows.map(metadataView)
	}
	markDelivered(id: string): void {
		this.db.prepare("UPDATE tool_jobs SET delivered_at = ? WHERE id = ?").run(Date.now(), id)
	}
	failures(sessionId?: string): FailureEvent[] {
		const rows = (
			sessionId
				? this.db
						.prepare(
							"SELECT * FROM tool_job_failures WHERE session_id = ? AND status = 'queued' AND next_attempt_at <= ? ORDER BY id",
						)
						.all(sessionId, Date.now())
				: this.db
						.prepare(
							"SELECT * FROM tool_job_failures WHERE status = 'queued' AND next_attempt_at <= ? ORDER BY id",
						)
						.all(Date.now())
		) as { id: number; job_id: string; session_id: string; run_id: string | null; kind: FailureEvent["kind"] }[]
		return rows.map((r) => ({ id: r.id, jobId: r.job_id, sessionId: r.session_id, runId: r.run_id, kind: r.kind }))
	}
	claimFailures(sessionId: string, runId: string, ids?: number[]): FailureEvent[] {
		return this.db.transaction(() => {
			const events = this.failures(sessionId).filter((event) => !ids || ids.includes(event.id))
			for (const e of events)
				this.db
					.prepare("UPDATE tool_job_failures SET status = 'running', run_id = ? WHERE id = ?")
					.run(runId, e.id)
			return events
		})()
	}
	ackFailures(ids: number[], runId: string): void {
		for (const id of ids)
			this.db.prepare("UPDATE tool_job_failures SET status = 'done' WHERE id = ? AND run_id = ?").run(id, runId)
	}
	recoverFailures(): void {
		this.db.prepare("UPDATE tool_job_failures SET status = 'queued', run_id = NULL WHERE status = 'running'").run()
	}
	enqueueResume(id: string): void {
		const job = this.getMetadata(id)
		if (job?.owner.sessionId)
			this.db
				.prepare(
					"INSERT OR IGNORE INTO tool_job_failures(job_id, session_id, created_at, kind) VALUES (?, ?, ?, 'resume')",
				)
				.run(id, job.owner.sessionId, Date.now())
	}
	releaseFailures(runId: string): void {
		this.db
			.prepare(
				`UPDATE tool_job_failures SET status = 'queued', run_id = NULL,
			attempts = attempts + 1, next_attempt_at = ? + min(60000, 1000 * (1 << min(attempts, 6)))
			WHERE status = 'running' AND run_id = ?`,
			)
			.run(Date.now(), runId)
	}
}
