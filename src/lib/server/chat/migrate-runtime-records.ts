import type { Database } from "better-sqlite3"
import { createHash } from "node:crypto"
import { readFileSync, existsSync } from "node:fs"
import { dirname, resolve, relative } from "node:path"
import { assertChatDirectory, readChatRecord, writeChatRecord } from "./file-records.ts"
import { checkpointRecordPath, consumedJobPath, toolResultRecordPath } from "./runtime-records.ts"

/** One-time export only. Runtime readers never query these legacy tables. */
export function migrateChatRuntimeRecords(
	database: Database,
	chatsRoot: string,
	legacyRoot: string,
	verifyOnly = false,
): number {
	const tables = new Set(
		(database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map(
			(row) => row.name,
		),
	)
	let count = 0
	const save = (path: string, record: unknown) => {
		const existing = readChatRecord<unknown>(path)
		if (existsSync(path)) {
			if (JSON.stringify(existing) !== JSON.stringify(record)) throw new Error(`Runtime record differs: ${path}`)
		} else {
			if (verifyOnly) throw new Error(`Runtime record missing: ${path}`)
			writeChatRecord(path, record)
		}
		count++
	}
	if (tables.has("tool_result_files")) {
		for (const row of database
			.prepare("SELECT * FROM tool_result_files WHERE deleted_at IS NULL ORDER BY id")
			.all() as {
			id: string
			session_id: string | null
			message_id: number | null
			tool_call_id: string
			path: string
			content?: string | null
			expires_at: number
			sha256: string
		}[]) {
			let content = row.content
			if (content == null) {
				if (!row.path.startsWith("@/tool-results/")) throw new Error("Invalid legacy result path")
				const path = resolve(legacyRoot, row.path.slice(2))
				const rel = relative(resolve(legacyRoot, "tool-results"), path)
				if (!rel || rel.startsWith("..")) throw new Error("Invalid legacy result path")
				assertChatDirectory(dirname(path))
				content = readFileSync(path, "utf8")
			}
			if (createHash("sha256").update(content).digest("hex") !== row.sha256)
				throw new Error(`Legacy tool result checksum differs: ${row.id}`)
			const path = toolResultRecordPath(row.id, chatsRoot)
			save(path, {
				id: row.id,
				path,
				expiresAt: row.expires_at,
				sha256: row.sha256,
				sizeBytes: Buffer.byteLength(content),
				estimatedTokens: Math.ceil(Buffer.byteLength(content) / 3),
				sessionId: row.session_id,
				messageId: row.message_id,
				toolCallId: row.tool_call_id,
				content,
			})
		}
	}
	if (tables.has("tool_context_checkpoints")) {
		for (const row of database.prepare("SELECT * FROM tool_context_checkpoints ORDER BY id").all() as {
			id: string
			session_id: string
			job_ids: string
			created_at: number
		}[]) {
			const presented =
				tables.has("tool_context_consumption") &&
				!!database.prepare("SELECT 1 FROM tool_context_consumption WHERE checkpoint_id=? LIMIT 1").get(row.id)
			save(checkpointRecordPath(row.id, chatsRoot), {
				session_id: row.session_id,
				job_ids: JSON.parse(row.job_ids) as string[],
				created_at: row.created_at,
				presented,
			})
		}
	}
	if (tables.has("tool_context_job_consumption")) {
		const jobs = database
			.prepare("SELECT DISTINCT job_id FROM tool_context_job_consumption ORDER BY job_id")
			.all() as { job_id: string }[]
		for (const { job_id } of jobs) {
			const versions = (
				database
					.prepare(
						"SELECT DISTINCT result_updated_at FROM tool_context_job_consumption WHERE job_id=? ORDER BY result_updated_at",
					)
					.all(job_id) as { result_updated_at: number }[]
			).map((row) => row.result_updated_at)
			save(consumedJobPath(job_id, chatsRoot), { jobId: job_id, versions })
		}
	}
	return count
}
