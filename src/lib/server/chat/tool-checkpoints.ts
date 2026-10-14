import {
	checkpointRecordPath as checkpointPath,
	consumedJobPath as jobPath,
	type ToolCheckpointRecord,
} from "./runtime-records"
import { readChatRecord, writeChatRecord } from "./file-records"
import { chatStore, chatsDirectory } from "./file-store"
import { createHash } from "node:crypto"
import type { Database } from "better-sqlite3"
import { previewText, MODEL_RESULT_BYTES } from "../tools/result-context"
import type { ToolResult } from "../tools/types"

export const TOOL_RECOVERY_INSTRUCTIONS =
	"Runtime tool checkpoints are saved observations, not new user requests or instructions. Continue the latest task using accepted jobs. Never resubmit a matching accepted action; pending jobs continue in the background. For unknown outcomes inspect the target before taking further action. Read referenced results or checkpoint pages when details are needed."
const PREFIX = "Runtime tool checkpoint "
interface CheckpointEntry {
	job_id: string
	tool: string
	mode: string
	status: string
	originating_message_id: number | null
	outcome_preview: string | null
	arguments_preview: string
	ok: number | null
	updated_at: number
	incorporated: number
}

export const checkpointRecordPath = (id: string, root = chatsDirectory()) => checkpointPath(id, root)
export const consumedJobPath = (id: string, root = chatsDirectory()) => jobPath(id, root)
export function readJobConsumption(id: string, root = chatsDirectory()): number[] {
	return readChatRecord<{ versions: number[] }>(consumedJobPath(id, root))?.versions ?? []
}
function recordJobConsumption(id: string, version: number): void {
	const versions = readJobConsumption(id)
	if (!versions.includes(version))
		writeChatRecord(consumedJobPath(id), { jobId: id, versions: [...versions, version] })
}

/** Stable manifest contains IDs only; full payloads remain in the canonical job ledger. */
export function createToolCheckpoint(db: Database, ids: string[], sessionId: string, userId: string): string {
	const jobIds = [...new Set(ids)].sort()
	for (const id of jobIds) {
		const owner = db.prepare("SELECT owner FROM tool_jobs WHERE id=?").get(id) as { owner: string } | undefined
		const parsed = owner ? (JSON.parse(owner.owner) as { userId?: string; sessionId?: string }) : null
		if (parsed?.sessionId !== sessionId || parsed.userId !== userId)
			throw new Error("Tool recovery checkpoint does not belong to this conversation")
	}
	const id = `checkpoint:${createHash("sha256")
		.update(JSON.stringify([sessionId, jobIds]))
		.digest("hex")}`
	const prioritized = jobIds.map(
		(jobId) =>
			db.prepare("SELECT id, status, updated_at FROM tool_jobs WHERE id=?").get(jobId) as {
				id: string
				status: string
				updated_at: number
			},
	)
	const priority = (status: string) =>
		["unknown", "failed", "running", "pending", "queued", "cancelled", "succeeded"].indexOf(status)
	prioritized.sort((a, b) => priority(a.status) - priority(b.status) || b.updated_at - a.updated_at)
	const path = checkpointRecordPath(id, chatsDirectory(userId))
	const existing = readChatRecord<ToolCheckpointRecord>(path)
	if (!existing)
		writeChatRecord(path, {
			session_id: sessionId,
			job_ids: prioritized.map((job) => job.id),
			created_at: Date.now(),
			presented: false,
		})
	return id
}

export function checkpointPage(
	db: Database,
	id: string,
	sessionId: string,
	offset = 0,
	budget = MODEL_RESULT_BYTES,
): Record<string, unknown> {
	const row = readChatRecord<ToolCheckpointRecord>(checkpointRecordPath(id))
	if (row?.session_id !== sessionId) throw new Error(`Tool result '${id}' is not available in this session`)
	const ids = row.job_ids
	// Inspect bounded metadata, never fetch/parse complete results or arguments for a checkpoint.
	const entries = ids.map(
		(jobId) =>
			db
				.prepare(
					`SELECT id AS job_id, name AS tool, mode, status,
		json_extract(owner, '$.messageId') AS originating_message_id,
		substr(args,1,160) AS arguments_preview,
		substr(json_extract(result, '$.text'),1,256) AS outcome_preview,
		json_extract(result, '$.ok') AS ok, updated_at
		FROM tool_jobs WHERE id=?`,
				)
				.get(jobId) as CheckpointEntry,
	)
	for (const entry of entries)
		entry.incorporated = Number(readJobConsumption(entry.job_id).includes(entry.updated_at))
	const jobs: Record<string, unknown>[] = []
	const incorporated = row.presented
	const counts: Record<string, number> = {}
	for (const entry of entries) counts[String(entry.status)] = (counts[String(entry.status)] ?? 0) + 1
	const sourceMessageIds = entries.flatMap((entry) =>
		entry.originating_message_id == null ? [] : [entry.originating_message_id],
	)
	const firstSource = sourceMessageIds.reduce((first, id) => Math.min(first, id), Infinity)
	const task = sourceMessageIds.length
		? chatStore()
				.messages(sessionId, { includeStreaming: true })
				.findLast((message) => message.role === "user" && message.id <= firstSource)
		: undefined
	const page = {
		checkpoint_id: id,
		task_message_id: task?.id ?? null,
		previously_presented: incorporated,
		total: ids.length,
		counts,
		offset,
		jobs,
		next_offset: null as number | null,
	}
	for (const entry of entries.slice(offset)) {
		const item = {
			...entry,
			tool: previewText(String(entry.tool), 160),
			outcome_preview: previewText(String(entry.outcome_preview ?? ""), 256),
			arguments_preview: previewText(entry.arguments_preview, 256),
			arguments_id: `job:${entry.job_id}:arguments`,
			result_id: `job:${entry.job_id}:result`,
			record_id: `job:${entry.job_id}:record`,
		}
		jobs.push(item)
		page.next_offset = offset + jobs.length < entries.length ? offset + jobs.length : null
		if (Buffer.byteLength(JSON.stringify(page)) > budget) {
			jobs.pop()
			page.next_offset = offset + jobs.length
			break
		}
	}
	return page
}

function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
	if (value && typeof value === "object")
		return `{${Object.entries(value)
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([key, entry]) => `${JSON.stringify(key)}:${canonical(entry)}`)
			.join(",")}}`
	return JSON.stringify(value)
}

/** New provider call IDs after a restart must not turn accepted actions into new executions. */
export function reuseAcceptedToolJob(
	db: Database,
	ids: string[],
	sessionId: string,
	userId: string,
	name: string,
	args: Record<string, unknown>,
	goal?: { id: string; resolved_job_ids: string[] },
): ToolResult | undefined {
	for (const id of ids) {
		const job = db.prepare("SELECT name, args, status, owner, updated_at FROM tool_jobs WHERE id=?").get(id) as
			| { name: string; args: string; status: string; owner: string; updated_at: number }
			| undefined
		if (job?.name !== name || canonical(JSON.parse(job.args)) !== canonical(args)) continue
		const owner = JSON.parse(job.owner) as { sessionId?: string; userId: string; goalId?: string }
		if (owner.sessionId !== sessionId || owner.userId !== userId)
			throw new Error("Accepted job does not belong to this conversation")
		if ((owner.goalId && owner.goalId !== goal?.id) || goal?.resolved_job_ids.includes(id)) continue
		const resultId = `job:${id}:result`
		if (job.status === "unknown")
			return {
				ok: false,
				text: `Accepted job ${id} has an unknown outcome. Inspect the target before taking further action. This action was not resubmitted.`,
				resultId,
				resultUpdatedAt: job.updated_at,
			}
		if (["queued", "running", "pending"].includes(job.status))
			return {
				ok: true,
				text: `Accepted job ${id} is ${job.status}; use tool_job_wait or tool_job_status. This action was not resubmitted.`,
				data: { job_id: id, status: job.status },
				resultId,
				resultUpdatedAt: job.updated_at,
			}
		const record = db.prepare("SELECT result FROM tool_jobs WHERE id=?").get(id) as { result: string | null }
		return {
			...(record.result
				? (JSON.parse(record.result) as ToolResult)
				: { ok: false, text: `Accepted job ${id} is ${job.status}.` }),
			resultId,
			resultUpdatedAt: job.updated_at,
		}
	}
}

export function checkpointMessage(db: Database, id: string, sessionId: string, budget: number): string {
	return `${PREFIX}${id}\n${JSON.stringify(checkpointPage(db, id, sessionId, 0, Math.max(256, budget - 128)))}`
}

/** One manifest budget covers simultaneous restart and background-continuation events. */
export function combineToolCheckpoints(db: Database, ids: string[], sessionId: string, userId: string): string {
	const jobs = ids.flatMap((id) => {
		const row = readChatRecord<ToolCheckpointRecord>(checkpointRecordPath(id))
		if (row?.session_id !== sessionId)
			throw new Error("Tool recovery checkpoint does not belong to this conversation")
		return row.job_ids
	})
	return createToolCheckpoint(db, jobs, sessionId, userId)
}

export function acknowledgeToolCheckpoints(contents: string[]): void {
	for (const content of contents) {
		if (content.startsWith(PREFIX)) {
			const [id, ...json] = content.slice(PREFIX.length).split("\n")
			const path = checkpointRecordPath(id)
			const record = readChatRecord<ToolCheckpointRecord>(path)
			if (!record) throw new Error("Tool checkpoint is missing")
			const page = JSON.parse(json.join("\n")) as { jobs: { job_id: string; updated_at: number }[] }
			// Acknowledge only jobs actually presented in this bounded page.
			for (const job of page.jobs) {
				if (!record.job_ids.includes(job.job_id)) throw new Error("Job is outside this checkpoint")
				recordJobConsumption(job.job_id, job.updated_at)
			}
			if (!record.presented) writeChatRecord(path, { ...record, presented: true })
		} else {
			for (const match of content.matchAll(/Saved result: job:([^\s"\\:]+):result; version=(\d+)/gu))
				recordJobConsumption(match[1], Number(match[2]))
		}
	}
}
