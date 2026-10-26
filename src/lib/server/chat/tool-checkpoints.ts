import { shortcodeLabel, runtimeJson, type ToolCallPart } from "@clara/shared"
import {
	checkpointRecordPath as checkpointPath,
	consumedJobPath as jobPath,
	type ToolCheckpointRecord,
} from "./runtime-records"
import { readChatRecord, writeChatRecord, assertChatDirectory } from "./file-records"
import { chatStore, chatsDirectory } from "./file-store"
import { createHash } from "node:crypto"
import { existsSync, readdirSync, rmSync } from "node:fs"
import { join } from "node:path"
import type { ToolJobStore } from "../tools/jobs/store"
import { previewText, MODEL_RESULT_BYTES } from "../tools/result-context"
import type { ToolResult } from "../tools/types"

const PREFIX = "Runtime tool checkpoint "
interface CheckpointEntry {
	shortcode?: string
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
	const directory = join(root, ".recovery")
	if (!existsSync(directory)) return []
	return [
		...new Set(
			readdirSync(directory)
				.filter((name) => /^[a-f0-9]{64}\.json$/.test(name))
				.flatMap((name) => readChatRecord<ToolCheckpointRecord>(join(directory, name))?.versions?.[id] ?? []),
		),
	]
}
/** Recovery manifests describe only work that still exists. */
export function pruneToolCheckpoints(db: ToolJobStore, root = chatsDirectory()): void {
	const directory = join(root, ".recovery")
	if (!existsSync(directory)) return
	assertChatDirectory(directory)
	for (const name of readdirSync(directory)) {
		if (!/^[a-f0-9]{64}\.json$/.test(name)) continue
		const path = join(directory, name),
			record = readChatRecord<ToolCheckpointRecord>(path)
		if (!record) continue
		const ids = record.job_ids.filter((id) => db.getMetadata(id) !== null)
		if (!ids.length) {
			rmSync(path, { force: true })
			rmSync(path + ".bak", { force: true })
		} else if (ids.length !== record.job_ids.length)
			writeChatRecord(path, {
				...record,
				job_ids: ids,
				versions: Object.fromEntries(Object.entries(record.versions ?? {}).filter(([id]) => ids.includes(id))),
			})
	}
	const obsolete = join(directory, "jobs")
	if (existsSync(obsolete)) {
		assertChatDirectory(obsolete)
		for (const name of readdirSync(obsolete)) {
			if (/^[a-f0-9]{64}\.json(?:\.bak)?$/.test(name)) rmSync(join(obsolete, name), { force: true })
		}
	}
}

/** Stable manifest contains IDs only; full payloads remain in the canonical job ledger. */
export function createToolCheckpoint(db: ToolJobStore, ids: string[], sessionId: string, userId: string): string {
	const jobIds = [...new Set(ids)].filter((id) => db.getMetadata(id) !== null).sort()
	for (const id of jobIds) {
		const parsed = db.getMetadata(id)?.owner
		if (parsed?.sessionId !== sessionId || parsed.userId !== userId)
			throw new Error("Tool recovery checkpoint does not belong to this conversation")
	}
	const id = `checkpoint:${createHash("sha256")
		.update(JSON.stringify([sessionId, jobIds]))
		.digest("hex")}`
	const prioritized = jobIds.map((jobId) => {
		const job = db.getMetadata(jobId)!
		return { id: job.id, status: job.status, updated_at: job.updatedAt }
	})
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
	db: ToolJobStore,
	id: string,
	sessionId: string,
	offset = 0,
	budget = MODEL_RESULT_BYTES,
): Record<string, unknown> {
	const row = readChatRecord<ToolCheckpointRecord>(checkpointRecordPath(id))
	if (row?.session_id !== sessionId) throw new Error(`Tool result '${id}' is not available in this session`)
	const ids = row.job_ids.filter((id) => db.getMetadata(id) !== null)
	// Inspect bounded metadata, never fetch/parse complete results or arguments for a checkpoint.
	const entries: CheckpointEntry[] = ids.map((jobId) => {
		const row = db.getMetadata(jobId)
		if (!row) throw new Error("Checkpoint job unavailable")
		const summary = db.getSummary(jobId)!
		const origin = row.callId.startsWith("sc_")
			? chatStore()
					.messages(sessionId, { includeStreaming: true })
					.find((message) => message.id === row.owner.messageId)
					?.content.parts.find(
						(part): part is ToolCallPart =>
							part.type === "tool_call" && part.id === row.callId && !!part.shortcode,
					)
			: undefined
		return {
			job_id: row.id,
			...(origin?.shortcode
				? {
						shortcode: shortcodeLabel({
							name: origin.shortcode.name,
							callId: row.callId,
							status:
								row.status === "succeeded"
									? "completed"
									: row.status === "failed" || row.status === "unknown" || row.status === "cancelled"
										? row.status
										: "pending",
							jobId: row.id,
						}),
					}
				: {}),
			tool: row.name,
			mode: row.mode,
			status: row.status,
			originating_message_id: row.owner.messageId ?? null,
			arguments_preview: summary.argumentsPreview,
			outcome_preview: summary.outcomePreview,
			ok: summary.ok === null ? null : Number(summary.ok),
			updated_at: row.updatedAt,
			incorporated: 0,
		}
	})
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
	db: ToolJobStore,
	ids: string[],
	sessionId: string,
	userId: string,
	name: string,
	args: Record<string, unknown>,
): ToolResult | undefined {
	for (const id of ids) {
		const job = db.getMetadata(id)
		if (!job) continue
		if (job?.name !== name || canonical(db.getArguments(id)) !== canonical(args)) continue
		const owner = job.owner
		if (owner.sessionId !== sessionId || owner.userId !== userId)
			throw new Error("Accepted job does not belong to this conversation")
		const resultId = `job:${id}:result`
		if (job.status === "unknown")
			return {
				ok: false,
				text: `Accepted job ${id} has an unknown outcome. Inspect the target before taking further action. This action was not resubmitted.`,
				resultId,
				resultUpdatedAt: job.updatedAt,
			}
		if (["queued", "running", "pending"].includes(job.status))
			return {
				ok: true,
				text: `Accepted job ${id} is ${job.status}; use tool_job_wait or tool_job_status. This action was not resubmitted.`,
				data: { job_id: id, status: job.status },
				resultId,
				resultUpdatedAt: job.updatedAt,
			}
		const result = db.getResult(id)
		return {
			...(result ?? { ok: false, text: `Accepted job ${id} is ${job.status}.` }),
		}
	}
}

export function checkpointMessage(db: ToolJobStore, id: string, sessionId: string, budget: number): string {
	return `${PREFIX}${id}\n${runtimeJson(checkpointPage(db, id, sessionId, 0, Math.max(256, budget - 128)))}`
}

/** One manifest budget covers simultaneous restart and background-continuation events. */
export function combineToolCheckpoints(db: ToolJobStore, ids: string[], sessionId: string, userId: string): string {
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
			const versions = { ...record.versions }
			for (const job of page.jobs) {
				if (!record.job_ids.includes(job.job_id)) throw new Error("Job is outside this checkpoint")
				versions[job.job_id] = [...new Set([...(versions[job.job_id] ?? []), job.updated_at])]
			}
			writeChatRecord(path, { ...record, presented: true, versions })
		}
	}
}
