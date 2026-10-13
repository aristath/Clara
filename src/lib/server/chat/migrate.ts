import { join } from "node:path"
import { readChatRecord, writeChatRecord } from "./file-records.ts"
import Database from "better-sqlite3"
import { createHash } from "node:crypto"
import { existsSync, lstatSync } from "node:fs"
import { isDeepStrictEqual } from "node:util"
import { textContent, type MessageContent } from "@clara/shared"
import { FileChatStore } from "./file-store.ts"
import {
	parseMarkdownChat,
	serializeMarkdownChat,
	type FileChatMessage,
	type FileChatMetadata,
	type MarkdownChat,
} from "./markdown.ts"

interface LegacySession {
	id: string
	name: string
	name_source?: string
	created_at: number
	updated_at: number
	agent_id: string | null
	archived_at?: number | null
	meta?: string | null
}
interface LegacyMessage {
	id: number
	session_id: string
	role: "user" | "assistant"
	content: string
	created_at: number
	state?: "streaming" | "final"
	kind?: "raw" | "summary"
	finalized_at?: number | null
}
export interface ChatMigrationReport {
	source: string
	destination: string
	conversations: number
	messages: number
	archived: number
	private: number
	summaries: number
	written: number
	verified: number
	sourceDigest: string
	messageSequence: number
}

/** Read-only source, exclusive destination creation, exact parsed verification, and safe restart. */
export function migrateChatDatabase(
	source: string,
	destination: string,
	options: { dryRun?: boolean; verifyOnly?: boolean } = {},
): ChatMigrationReport {
	const database = new Database(source, { readonly: true, fileMustExist: true })
	database.pragma("query_only = ON")
	const report: ChatMigrationReport = {
		source,
		destination,
		conversations: 0,
		messages: 0,
		archived: 0,
		private: 0,
		summaries: 0,
		written: 0,
		verified: 0,
		sourceDigest: "",
		messageSequence: 0,
	}
	const digest = createHash("sha256")
	const files = new FileChatStore(destination)
	try {
		if (
			existsSync(destination) &&
			(!lstatSync(destination).isDirectory() || lstatSync(destination).isSymbolicLink())
		)
			throw new Error("Migration destination must be a real directory")
		database.exec("BEGIN")
		const tables = new Set(
			(database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name: string }[]).map(
				(row) => row.name,
			),
		)
		if (!tables.has("sessions") || !tables.has("messages"))
			throw new Error("Source does not contain legacy chat tables")
		const maximum = database.prepare("SELECT MAX(id) AS id FROM messages").get() as { id: number | null }
		const sequence = tables.has("sqlite_sequence")
			? (database
					.prepare(
						"SELECT MAX(seq) AS seq FROM sqlite_sequence WHERE name IN ('messages','chat_message_queue')",
					)
					.get() as { seq: number } | undefined)
			: undefined
		report.messageSequence = Math.max(maximum.id ?? 0, sequence?.seq ?? 0)
		const receipts = new Map<number, string>()
		if (tables.has("chat_message_queue")) {
			for (const row of database
				.prepare(
					"SELECT message_id, request_id FROM chat_message_queue WHERE message_id IS NOT NULL ORDER BY created_at",
				)
				.all() as { message_id: number; request_id: string }[])
				receipts.set(row.message_id, row.request_id)
		}
		const reactions = new Map<number, { type: string; created_at?: number; processed?: number }>()
		if (tables.has("reactions")) {
			for (const row of database.prepare("SELECT * FROM reactions").all() as {
				message_id: number
				type: string
				created_at?: number
				processed?: number
			}[])
				reactions.set(row.message_id, row)
		}
		const sessions = database.prepare("SELECT * FROM sessions ORDER BY id").all() as LegacySession[]
		const messages = database.prepare("SELECT * FROM messages WHERE session_id=? ORDER BY id")
		for (const session of sessions) {
			const rows = messages.all(session.id) as LegacyMessage[]
			digest.update(JSON.stringify({ session, rows }) + "\n")
			const meta = session.meta ? (JSON.parse(session.meta) as Record<string, unknown>) : {}
			if (tables.has("chat_memory_reviews")) {
				const review = database
					.prepare("SELECT reviewed_through_id, reviewed_at FROM chat_memory_reviews WHERE session_id=?")
					.get(session.id) as { reviewed_through_id: number; reviewed_at: number } | undefined
				if (review) {
					meta.memory_review_through_id = review.reviewed_through_id
					meta.memory_review_at = review.reviewed_at
				}
			}
			const metadata: FileChatMetadata = {
				format: 1,
				id: session.id,
				name: session.name,
				name_source: session.name_source ?? "manual",
				created_at: session.created_at,
				updated_at: session.updated_at,
				agent_id: session.agent_id ?? null,
				archived_at: session.archived_at ?? null,
				meta,
			}
			const migrated: FileChatMessage[] = rows.map((row) => ({
				id: row.id,
				session_id: row.session_id,
				role: row.role,
				content: legacyMessageContent(row.content),
				created_at: row.created_at,
				state: row.state ?? "final",
				kind: row.kind ?? "raw",
				finalized_at: row.finalized_at ?? null,
				...(receipts.has(row.id) ? { request_id: receipts.get(row.id)! } : {}),
				...(reactions.has(row.id)
					? {
							reaction: reactions.get(row.id)!.type,
							...(reactions.get(row.id)!.created_at !== undefined
								? { reaction_created_at: reactions.get(row.id)!.created_at }
								: {}),
							...(reactions.get(row.id)!.processed !== undefined
								? { reaction_processed: reactions.get(row.id)!.processed === 1 }
								: {}),
						}
					: {}),
			}))
			const chat: MarkdownChat = { metadata, messages: migrated }
			const content = serializeMarkdownChat(chat)
			assertSame(chat, parseMarkdownChat(content))
			report.conversations++
			report.messages += rows.length
			if (metadata.archived_at !== null) report.archived++
			if ((meta.privacy as { private?: boolean } | undefined)?.private) report.private++
			report.summaries += rows.filter((row) => row.kind === "summary").length
			const path = files.path(session.id)
			const existing = files.read(session.id)
			if (existing) {
				assertSame(chat, existing)
				report.verified++
				continue
			}
			if (options.verifyOnly) throw new Error(`Migrated conversation is missing: ${path}`)
			if (options.dryRun) continue
			files.write(chat, true)
			assertSame(chat, files.read(session.id)!)
			report.written++
			report.verified++
		}
		const orphan = database
			.prepare(
				"SELECT COUNT(*) AS count FROM messages m LEFT JOIN sessions s ON s.id=m.session_id WHERE s.id IS NULL",
			)
			.get() as { count: number }
		if (orphan.count)
			throw new Error(
				`Source contains ${orphan.count} messages without a conversation; migration cannot be considered complete`,
			)
		const writeRecord = (path: string, value: unknown) => {
			const existing = readChatRecord<unknown>(path)
			if (existing !== null) {
				if (!isDeepStrictEqual(existing, value))
					throw new Error(`Migrated runtime record differs from source: ${path}`)
			} else if (options.verifyOnly) throw new Error(`Missing runtime record: ${path}`)
			else if (!options.dryRun) writeChatRecord(path, value)
			digest.update(JSON.stringify({ path: path.slice(destination.length), value }) + "\n")
		}
		if (tables.has("chat_message_queue")) {
			const columns = database.prepare("PRAGMA table_info(chat_message_queue)").all() as { name: string }[]
			if (columns.some((c) => c.name === "status")) {
				for (const row of database.prepare("SELECT * FROM chat_message_queue ORDER BY id").all() as {
					id: number
				}[]) {
					report.messageSequence = Math.max(report.messageSequence, row.id)
					writeRecord(join(destination, ".queue", `${row.id}.json`), row)
				}
			}
		}
		if (tables.has("chat_run_records")) {
			for (const row of database.prepare("SELECT rowid, * FROM chat_run_records ORDER BY rowid").all() as {
				rowid: number
				id: string
				title: string
				ref_id: string | null
				status: string
				summary: string | null
				error: string | null
				created_at: number
				updated_at: number
			}[]) {
				if (!/^[a-zA-Z0-9_-]{1,180}$/.test(row.id)) throw new Error("Invalid legacy run ID")
				report.messageSequence = Math.max(report.messageSequence, row.rowid)
				writeRecord(join(destination, ".runs", `${row.id}.json`), {
					sequenceId: row.rowid,
					id: row.id,
					kind: "chat",
					title: row.title,
					refId: row.ref_id,
					status: row.status,
					summary: row.summary,
					error: row.error,
					createdAt: row.created_at,
					updatedAt: row.updated_at,
				})
				if (tables.has("chat_run_events")) {
					const events = (
						database
							.prepare("SELECT * FROM chat_run_events WHERE run_id=? ORDER BY created_at,id")
							.all(row.id) as { id: number; event_type: string; payload: string; created_at: number }[]
					).map((event) => {
						let payload: unknown = event.payload
						try {
							payload = JSON.parse(event.payload)
						} catch {
							/* Legacy plain text remains readable. */
						}
						return {
							id: event.id,
							runId: row.id,
							eventType: event.event_type,
							payload,
							createdAt: event.created_at,
						}
					})
					writeRecord(join(destination, ".runs", `${row.id}.events.json`), events)
				}
			}
		}
		for (const entity of ["messages", "runs"] as const) {
			const deletes = tables.has("sync_deletes")
				? (database
						.prepare("SELECT MAX(seq) AS seq,id FROM sync_deletes WHERE entity=? GROUP BY id ORDER BY seq")
						.all(entity) as {
						seq: number
						id: number
					}[])
				: []
			const updates = tables.has("sync_updates")
				? (database
						.prepare("SELECT MAX(seq) AS seq,id FROM sync_updates WHERE entity=? GROUP BY id ORDER BY seq")
						.all(entity) as {
						seq: number
						id: number
					}[])
				: []
			report.messageSequence = deletes.reduce(
				(maximum, event) => Math.max(maximum, event.id),
				report.messageSequence,
			)
			const known: Record<string, string> = {}
			const hash = (id: number, value: unknown) => {
				known[id] = createHash("sha256").update(JSON.stringify(value)).digest("hex")
			}
			const visible = (id: string) => {
				const session = sessions.find((s) => s.id === id)
				const meta = session?.meta ? (JSON.parse(session.meta) as { system?: { kind?: string } }) : {}
				return id !== "system_notifications" && !["autonomy", "worker"].includes(meta.system?.kind ?? "")
			}
			let highWater = maximum.id ?? 0
			if (entity === "messages") {
				for (const session of sessions) {
					if (!visible(session.id)) continue
					for (const row of messages.all(session.id) as LegacyMessage[]) {
						if ((row.kind ?? "raw") !== "raw" || (row.state ?? "final") !== "final") continue
						hash(row.id, {
							id: row.id,
							session_id: row.session_id,
							role: row.role,
							content: JSON.stringify(legacyMessageContent(row.content)),
							created_at: row.created_at,
						})
					}
				}
			} else {
				highWater = 0
				if (tables.has("chat_run_records"))
					for (const row of database.prepare("SELECT rowid, * FROM chat_run_records").all() as Record<
						string,
						unknown
					>[]) {
						highWater = Math.max(highWater, Number(row.rowid))
						if (typeof row.ref_id === "string" && !visible(row.ref_id)) continue
						hash(Number(row.rowid), {
							rowid: row.rowid,
							id: row.id,
							title: row.title ?? null,
							ref_id: row.ref_id ?? null,
							status: row.status,
							summary: row.summary ?? null,
							error: row.error ?? null,
							created_at: row.created_at,
							updated_at: row.updated_at,
						})
					}
			}
			writeRecord(join(destination, ".sync", `${entity}.json`), {
				known,
				sequence: [...deletes, ...updates].reduce((maximum, event) => Math.max(maximum, event.seq), 0),
				highWater,
				updates,
				deletes,
			})
		}
		report.sourceDigest = digest.digest("hex")
		if (!options.dryRun && !options.verifyOnly) files.seedMessageSequence(report.messageSequence)
		database.exec("COMMIT")
		return report
	} finally {
		database.close()
	}
}

function assertSame(expected: MarkdownChat, actual: MarkdownChat): void {
	// Shared normalization can add optional properties with value undefined; JSON storage omits them.
	if (!isDeepStrictEqual(JSON.parse(JSON.stringify(expected)), actual))
		throw new Error(
			`Migrated conversation '${expected.metadata.id}' differs from its source; refusing to overwrite it`,
		)
}

function legacyMessageContent(value: string): MessageContent {
	try {
		const parsed = JSON.parse(value) as MessageContent
		if (parsed && [1, 2, 3].includes(parsed.version) && Array.isArray(parsed.parts)) return parsed
	} catch {
		// Legacy plain text, including JSON-looking prose, remains exactly that text.
	}
	return textContent(value)
}
