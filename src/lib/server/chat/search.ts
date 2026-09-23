import { createHash } from "node:crypto"
import type { Database as DatabaseType } from "better-sqlite3"
import type { SessionStmts } from "../core/user-db"
import { getSessionsHandle, stmts } from "../core/user-db"
import type { Settings } from "$lib/types/settings"
import { formatLocalDateTime } from "@clara/shared"
import {
	embedTextBatch,
	embeddingConfigFromSettings,
	embedTexts as embedWithOpenAICompatibleApi,
	type EmbeddingConfig,
} from "../embeddings"
import { loadSettings } from "../core/settings"
import { currentUserId, runWithUserContext } from "../core/users"
import { llmString } from "../llm/strings"
import { displayText, parseStoredContent } from "$lib/types/chat"
import { AUTONOMY_SESSION_META_PATH, AUTONOMY_SESSION_META_VALUE } from "./internal-sessions"

const DEFAULT_EMBED_TIMEOUT_MS = 8_000
const DEFAULT_SEARCH_LIMIT = 5
const DEFAULT_INDEX_BATCH = 120
const DEFAULT_INDEX_SCAN_PAGE = 500
const DEFAULT_SEARCH_POOL = 5000
const MIN_TEXT_LENGTH = 12
const MAX_EMBED_TEXT_CHARS = 1200
const DEFAULT_QUEUE_DELAY_MS = 1500
const queuedIndexTimers = new Map<string, ReturnType<typeof setTimeout>>()

interface MessageRow {
	id: number
	session_id: string
	role: "user" | "assistant"
	content: string
	created_at: number
	session_name: string
	message_hash?: string | null
	embedding_hash?: string | null
	model?: string
	dim?: number
	embedding?: Buffer
	content_hash?: string
}

export interface PreviousChatSearchResult {
	messageId: number
	sessionId: string
	sessionName: string
	createdAt: number
	score: number
	snippet: string
}

export interface ChatEmbeddingStats {
	messages: number
	embeddings: number
	reviewCursors: number
	pendingReviewMessages: number
	coverage: number
}

interface SearchOptions {
	limit?: number
	indexBatch?: number
	indexBefore?: number
	searchPool?: number
	stmts?: SessionStmts
	embedTexts?: (texts: string[], config: EmbeddingConfig) => Promise<number[][]>
}

export async function searchPreviousChats(
	settings: Settings,
	query: string,
	options: SearchOptions = {},
): Promise<PreviousChatSearchResult[]> {
	const normalizedQuery = normalizeText(query)
	if (!shouldSearch(normalizedQuery)) return []

	const handle = options.stmts ?? stmts
	const limit = clampInt(options.limit ?? DEFAULT_SEARCH_LIMIT, 1, 20)
	const lexical = lexicalSearch(handle, normalizedQuery, limit)
	const config = chatEmbeddingConfig(settings)
	const embedTexts = options.embedTexts ?? embedWithOpenAICompatibleApi
	try {
		const indexBatch = clampInt(options.indexBatch ?? DEFAULT_INDEX_BATCH, 0, 1000)
		if (indexBatch > 0) {
			await indexRecentMessages(settings, {
				stmts: handle,
				limit: indexBatch,
				embedTexts,
				before: options.indexBefore,
			})
		}

		const [queryVector] = await embedTexts([truncate(normalizedQuery, MAX_EMBED_TEXT_CHARS)], config)
		if (!queryVector?.length) return lexical

		const rows = handle.listSearchableMessageEmbeddings.all(
			clampInt(options.searchPool ?? DEFAULT_SEARCH_POOL, 1, 50_000),
		) as MessageRow[]
		const semantic = rows
			.map((row) => {
				if (
					row.model !== config.model ||
					(config.dimensions !== undefined && row.dim !== config.dimensions) ||
					row.content_hash !== (row.message_hash ?? messageHash(row))
				) {
					return null
				}
				const vector = bufferToVector(row.embedding!, row.dim!)
				if (vector?.length !== queryVector.length) return null
				const score = cosineSimilarity(queryVector, vector)
				return { row, score }
			})
			.filter((item): item is { row: MessageRow; score: number } => Boolean(item))
			.sort((a, b) => b.score - a.score)
			.slice(0, limit)
			.map(({ row, score }) => searchResult(handle, row, score))
		return mergeSearchResults(semantic, lexical, limit)
	} catch {
		return lexical
	}
}

function lexicalSearch(handle: SessionStmts, query: string, limit: number): PreviousChatSearchResult[] {
	const match = query
		.match(/[\p{L}\p{N}][\p{L}\p{N}_-]*/gu)
		?.slice(0, 12)
		.map((token) => `"${token}"`)
		.join(" OR ")
	if (!match) return []
	const rows = handle.searchRawMessagesLexically.all(match, limit) as MessageRow[]
	return rows.map((row, index) => searchResult(handle, row, 1 / (index + 1)))
}

function searchResult(handle: SessionStmts, row: MessageRow, score: number): PreviousChatSearchResult {
	return {
		messageId: row.id,
		sessionId: row.session_id,
		sessionName: row.session_name,
		createdAt: row.created_at,
		score,
		snippet: buildContextSnippet(handle, row),
	}
}

function mergeSearchResults(
	semantic: PreviousChatSearchResult[],
	lexical: PreviousChatSearchResult[],
	limit: number,
): PreviousChatSearchResult[] {
	const merged = [...semantic]
	const seen = new Set(semantic.map((result) => result.messageId))
	for (const result of lexical) {
		if (seen.has(result.messageId)) continue
		merged.push(result)
		seen.add(result.messageId)
		if (merged.length >= limit) break
	}
	return merged.slice(0, limit)
}

export async function indexRecentMessages(
	settings: Settings,
	options: {
		stmts?: SessionStmts
		limit?: number
		before?: number
		embedTexts?: (texts: string[], config: EmbeddingConfig) => Promise<number[][]>
	} = {},
): Promise<{ indexed: number; skipped: number }> {
	const handle = options.stmts ?? stmts
	const config = chatEmbeddingConfig(settings)
	const target = clampInt(options.limit ?? DEFAULT_INDEX_BATCH, 1, 1000)
	const { candidates, scanned } = collectEmbeddingCandidates(handle, config, {
		before: options.before ?? Date.now() - 30_000,
		target,
	})

	if (!candidates.length) return { indexed: 0, skipped: scanned }

	const embedTexts = options.embedTexts ?? embedWithOpenAICompatibleApi
	const embeddings = await embedTextBatch(
		candidates.map((candidate) => candidate.text),
		config,
		embedTexts,
	)
	const now = Date.now()
	let indexed = 0
	for (let i = 0; i < candidates.length; i++) {
		const vector = embeddings[i]
		if (!vector?.length) continue
		handle.upsertMessageEmbedding.run(
			candidates[i].row.id,
			config.model,
			vector.length,
			vectorToBuffer(vector),
			candidates[i].hash,
			now,
		)
		indexed++
	}
	return { indexed, skipped: scanned - indexed }
}

function collectEmbeddingCandidates(
	handle: SessionStmts,
	config: EmbeddingConfig,
	options: { before: number; target: number },
): { candidates: { row: MessageRow; text: string; hash: string }[]; scanned: number } {
	const pageSize = clampInt(Math.max(options.target * 4, DEFAULT_INDEX_SCAN_PAGE), 1, 5000)
	const candidates: { row: MessageRow; text: string; hash: string }[] = []
	let cursor = Number.MAX_SAFE_INTEGER
	let scanned = 0

	while (candidates.length < options.target) {
		const rows = handle.listMessagesForEmbeddingPage.all(options.before, cursor, pageSize) as MessageRow[]
		if (!rows.length) break
		scanned += rows.length
		cursor = rows[rows.length - 1].id
		for (const row of rows) {
			const text = embeddingText(row)
			const hash = row.message_hash ?? messageHash(row)
			if (
				text.length >= MIN_TEXT_LENGTH &&
				(row.embedding_hash !== hash ||
					row.model !== config.model ||
					(config.dimensions !== undefined && row.dim !== config.dimensions))
			) {
				candidates.push({ row, text, hash })
				if (candidates.length >= options.target) break
			}
		}
		if (rows.length < pageSize) break
	}

	return { candidates, scanned }
}

export function queueChatEmbeddingIndex(options: { userId?: string; delayMs?: number; limit?: number } = {}): void {
	const userId = options.userId ?? currentUserId()
	const existing = queuedIndexTimers.get(userId)
	if (existing) clearTimeout(existing)

	const timer = setTimeout(
		() => {
			queuedIndexTimers.delete(userId)
			runWithUserContext(userId, () => {
				void indexQueuedMessages(options.limit ?? 32).catch((err) => {
					const message = err instanceof Error ? err.message : String(err)
					console.warn(`Queued chat embedding index failed for ${userId}: ${message}`)
				})
			})
		},
		Math.max(0, options.delayMs ?? DEFAULT_QUEUE_DELAY_MS),
	)
	timer.unref?.()
	queuedIndexTimers.set(userId, timer)
}

export function readChatEmbeddingStats(options: { database?: DatabaseType; settings: Settings }): ChatEmbeddingStats {
	try {
		const handle = options.database ?? getSessionsHandle().db
		const config = chatEmbeddingConfig(options.settings)
		const coverage = handle
			.prepare(
				`
			select count(*) as messages,
			       coalesce(sum(
			         case when e.message_id is not null
			                   and e.content_hash = m.embedding_content_hash
			                   and e.model = ?
			                   and (? is null or e.dim = ?)
			              then 1 else 0 end
			       ), 0) as embeddings
			from messages m
			join sessions s on s.id = m.session_id
			left join message_embeddings e on e.message_id = m.id
			where m.kind = 'raw'
			  and m.state = 'final'
			  and m.embedding_text_length >= ?
			  and coalesce(json_extract(s.meta, '$.privacy.private'), 0) != 1
			  and coalesce(json_extract(s.meta, '${AUTONOMY_SESSION_META_PATH}'), '') <> '${AUTONOMY_SESSION_META_VALUE}'
		`,
			)
			.get(config.model, config.dimensions ?? null, config.dimensions ?? null, MIN_TEXT_LENGTH) as {
			messages: number
			embeddings: number
		}
		const messages = Number(coverage.messages ?? 0)
		const embeddings = Number(coverage.embeddings ?? 0)
		const row = handle
			.prepare(
				`
			select
				(select count(*) from chat_memory_reviews) as reviewCursors,
				(
					select count(*)
					from messages m
					join sessions s on s.id = m.session_id
					left join chat_memory_reviews r on r.session_id = m.session_id
					where m.content <> ''
					  and m.created_at < ?
					  and m.id > coalesce(r.reviewed_through_id, 0)
					  and coalesce(json_extract(s.meta, '${AUTONOMY_SESSION_META_PATH}'), '') <> '${AUTONOMY_SESSION_META_VALUE}'
				) as pendingReviewMessages
		`,
			)
			.get(Date.now() - 45 * 60_000) as {
			reviewCursors: number
			pendingReviewMessages: number
		}
		return {
			messages,
			embeddings,
			reviewCursors: Number(row.reviewCursors ?? 0),
			pendingReviewMessages: Number(row.pendingReviewMessages ?? 0),
			coverage: messages > 0 ? Math.round((embeddings / messages) * 100) : 100,
		}
	} catch {
		return { messages: 0, embeddings: 0, reviewCursors: 0, pendingReviewMessages: 0, coverage: 0 }
	}
}

async function indexQueuedMessages(limit: number): Promise<void> {
	const settings = await loadSettings()
	await indexRecentMessages(settings, {
		limit,
		before: Date.now() + 1000,
	})
}

export function formatPreviousChatResults(results: PreviousChatSearchResult[]): string {
	if (!results.length) return llmString("tool_results.previous_chats.none")
	const parts = results.map((result, index) => {
		const date = formatLocalDateTime(result.createdAt)
		return llmString("tool_results.previous_chats.item", {
			index: index + 1,
			date,
			session_name: result.sessionName,
			message_id: result.messageId,
			session_id: result.sessionId,
			score: result.score.toFixed(3),
			snippet: result.snippet,
		})
	})
	return [llmString("tool_results.previous_chats.heading"), "", ...parts].join("\n\n")
}

function chatEmbeddingConfig(settings: Settings): EmbeddingConfig {
	return embeddingConfigFromSettings(settings, {
		timeoutMs: clampInt(settings.memoryContext?.timeoutMs ?? DEFAULT_EMBED_TIMEOUT_MS, 100, 30_000),
	})
}

function buildContextSnippet(handle: SessionStmts, row: MessageRow): string {
	const context = handle.listMessageContextWindow.all(
		row.session_id,
		Math.max(0, row.id - 2),
		row.id + 2,
	) as MessageRow[]
	const lines = context
		.map((message) => {
			const text = truncate(normalizeText(messageText(message)), 500)
			const role =
				message.role === "user"
					? llmString("tool_results.previous_chats.role.user")
					: llmString("tool_results.previous_chats.role.assistant")
			return `${role}: ${text}`
		})
		.filter((line) => line.trim().length > 0)
	return lines.join("\n")
}

function messageText(row: Pick<MessageRow, "content">): string {
	return displayText(parseStoredContent(row.content))
}

function embeddingText(row: Pick<MessageRow, "content">): string {
	return truncate(normalizeText(messageText(row)), MAX_EMBED_TEXT_CHARS)
}

function messageHash(row: Pick<MessageRow, "content">): string {
	return createHash("sha256").update(messageText(row)).digest("hex")
}

function normalizeText(text: string): string {
	return text.replace(/\s+/g, " ").trim()
}

function shouldSearch(query: string): boolean {
	if (query.length < MIN_TEXT_LENGTH) return false
	const lowered = query.toLowerCase()
	return !["ok", "okay", "thanks", "thank you", "yes", "no", "continue"].includes(lowered)
}

function vectorToBuffer(vector: number[]): Buffer {
	const buffer = Buffer.allocUnsafe(vector.length * 4)
	for (let i = 0; i < vector.length; i++) buffer.writeFloatLE(vector[i], i * 4)
	return buffer
}

function bufferToVector(buffer: Buffer, dim: number): number[] | null {
	if (!buffer || buffer.byteLength < dim * 4) return null
	const vector = new Array<number>(dim)
	for (let i = 0; i < dim; i++) vector[i] = buffer.readFloatLE(i * 4)
	return vector
}

function cosineSimilarity(a: number[], b: number[]): number {
	let dot = 0
	let aNorm = 0
	let bNorm = 0
	for (let i = 0; i < a.length; i++) {
		dot += a[i] * b[i]
		aNorm += a[i] * a[i]
		bNorm += b[i] * b[i]
	}
	if (!aNorm || !bNorm) return 0
	return dot / (Math.sqrt(aNorm) * Math.sqrt(bNorm))
}

function truncate(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max - 1).trim()}…`
}

function clampInt(value: number, min: number, max: number): number {
	if (!Number.isFinite(value)) return min
	return Math.max(min, Math.min(max, Math.floor(value)))
}
