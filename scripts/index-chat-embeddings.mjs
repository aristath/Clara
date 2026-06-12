#!/usr/bin/env node
import Database from "better-sqlite3"
import { createHash } from "node:crypto"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { existsSync, readdirSync } from "node:fs"
import { fileURLToPath, pathToFileURL } from "node:url"

const { DEFAULT_EMBEDDING_BASE_URL, DEFAULT_EMBEDDING_MODEL, DEFAULT_EMBEDDING_DIMS, embedTextBatch } =
	await loadEmbeddingModule()
const { displayText, parseStoredContent } = await loadChatContentModule()

const DEFAULT_BASE_URL = process.env.MEM0_EMBEDDING_BASE_URL || DEFAULT_EMBEDDING_BASE_URL
const DEFAULT_API_KEY = process.env.MEM0_EMBEDDING_API_KEY || process.env.OPENAI_API_KEY || "local"
const DEFAULT_MODEL = process.env.MEM0_EMBEDDING_MODEL || DEFAULT_EMBEDDING_MODEL
const DEFAULT_DIMENSIONS = positiveInt(process.env.MEM0_EMBEDDING_DIMS) ?? DEFAULT_EMBEDDING_DIMS
const CLARA_DIR = process.env.CLARA_DIR || join(homedir(), ".clara")
const USERS_DIR = join(CLARA_DIR, "users")
const MIN_TEXT_LENGTH = 12
const DEFAULT_MAX_TEXT_CHARS = 1200
const DEFAULT_SCAN_PAGE = 500

const args = parseArgs(process.argv.slice(2))
const users = args.allUsers ? listUsers() : [args.user || process.env.CLARA_USER_ID || process.env.CLARA_USER || "user-1"]
const limit = Number.isFinite(args.limit) ? args.limit : 0
const batchSize = Number.isFinite(args.batch) ? Math.max(1, Math.min(128, args.batch)) : 16
const maxTextChars = Number.isFinite(args.maxTextChars) ? Math.max(200, args.maxTextChars) : DEFAULT_MAX_TEXT_CHARS
const baseUrl = (args.baseUrl || DEFAULT_BASE_URL).replace(/\/$/, "")
const apiKey = args.apiKey || DEFAULT_API_KEY
const model = args.model || DEFAULT_MODEL
const dimensions = Number.isFinite(args.dimensions) ? Math.max(1, Math.floor(args.dimensions)) : DEFAULT_DIMENSIONS

let totalIndexed = 0
let totalSkipped = 0

for (const user of users) {
	const dbPath = join(USERS_DIR, sanitizeUserId(user), ".sessions.sqlite")
	if (!existsSync(dbPath)) {
		console.warn(`[${user}] skipped: ${dbPath} does not exist`)
		continue
	}
	const result = await indexUser(dbPath, {
		user,
		limit,
		batchSize,
		maxTextChars,
		embedding: { baseUrl, apiKey, model, dimensions },
		embedTextBatch,
	})
	totalIndexed += result.indexed
	totalSkipped += result.skipped
}

console.log(`Done. indexed=${totalIndexed} skipped=${totalSkipped}`)

async function loadEmbeddingModule() {
	const appRoot = dirname(dirname(fileURLToPath(import.meta.url)))
	return import(pathToFileURL(join(appRoot, "src/lib/server/embeddings.ts")).href)
}

async function loadChatContentModule() {
	const appRoot = dirname(dirname(fileURLToPath(import.meta.url)))
	return import(pathToFileURL(join(appRoot, "src/lib/types/chat.ts")).href)
}

async function indexUser(dbPath, config) {
	const db = new Database(dbPath)
	db.pragma("journal_mode = WAL")
	db.pragma("foreign_keys = ON")
	ensureSchema(db)
	try {
		const { candidates, scanned } = collectCandidates(db, config)

		let indexed = 0
		for (let offset = 0; offset < candidates.length; offset += config.batchSize) {
			const batch = candidates.slice(offset, offset + config.batchSize)
			const vectors = await config.embedTextBatch(
				batch.map((item) => item.text),
				config.embedding,
			)
			const now = Date.now()
			const tx = db.transaction(() => {
				for (let i = 0; i < batch.length; i++) {
					const vector = vectors[i]
					if (!Array.isArray(vector) || vector.length === 0) continue
					db.prepare(
						`
						INSERT INTO message_embeddings (message_id, model, dim, embedding, content_hash, created_at)
						VALUES (?, ?, ?, ?, ?, ?)
						ON CONFLICT(message_id) DO UPDATE SET
							model = excluded.model,
							dim = excluded.dim,
							embedding = excluded.embedding,
							content_hash = excluded.content_hash,
							created_at = excluded.created_at
					`,
					).run(
						batch[i].row.id,
						config.embedding.model,
						vector.length,
						vectorToBuffer(vector),
						batch[i].hash,
						now,
					)
					indexed++
				}
			})
			tx()
			console.log(
				`[${config.user}] indexed ${Math.min(offset + batch.length, candidates.length)}/${candidates.length}`,
			)
		}
		const skipped = scanned - indexed
		console.log(`[${config.user}] indexed=${indexed} skipped=${skipped}`)
		return { indexed, skipped }
	} finally {
		db.close()
	}
}

function collectCandidates(db, config) {
	const target = config.limit > 0 ? config.limit : Number.POSITIVE_INFINITY
	const pageSize = Math.max(DEFAULT_SCAN_PAGE, config.limit > 0 ? config.limit * 4 : DEFAULT_SCAN_PAGE)
	const selectPage = db.prepare(`
		SELECT m.id, m.content, e.content_hash AS embedding_hash, e.model, e.dim
		FROM messages m
		JOIN sessions s ON s.id = m.session_id
		LEFT JOIN message_embeddings e ON e.message_id = m.id
		WHERE m.id < ?
		ORDER BY m.id DESC
		LIMIT ?
	`)
	const candidates = []
	let cursor = Number.MAX_SAFE_INTEGER
	let scanned = 0
	while (candidates.length < target) {
		const rows = selectPage.all(cursor, pageSize)
		if (!rows.length) break
		scanned += rows.length
		cursor = rows[rows.length - 1].id
		for (const row of rows) {
			const text = truncate(messageText(row.content), config.maxTextChars)
			const hash = messageHash(row.content)
			if (
				text.length >= MIN_TEXT_LENGTH &&
				(row.embedding_hash !== hash ||
					row.model !== config.embedding.model ||
					row.dim !== config.embedding.dimensions)
			) {
				candidates.push({ row, text, hash })
				if (candidates.length >= target) break
			}
		}
		if (rows.length < pageSize) break
	}
	return { candidates, scanned }
}

function ensureSchema(db) {
	db.exec(`
		CREATE TABLE IF NOT EXISTS message_embeddings (
			message_id   INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
			model        TEXT NOT NULL,
			dim          INTEGER NOT NULL,
			embedding    BLOB NOT NULL,
			content_hash TEXT NOT NULL,
			created_at   INTEGER NOT NULL
		)
	`)
	db.exec("CREATE INDEX IF NOT EXISTS idx_message_embeddings_model ON message_embeddings(model)")
}

function messageText(content) {
	return normalizeWhitespace(displayText(parseStoredContent(String(content ?? ""))))
}

function messageHash(content) {
	return createHash("sha256").update(messageText(content)).digest("hex")
}

function vectorToBuffer(vector) {
	const buffer = Buffer.allocUnsafe(vector.length * 4)
	for (let i = 0; i < vector.length; i++) buffer.writeFloatLE(Number(vector[i]) || 0, i * 4)
	return buffer
}

function parseArgs(raw) {
	const out = { allUsers: false }
	for (let i = 0; i < raw.length; i++) {
		const arg = raw[i]
		if (arg === "--all-users") out.allUsers = true
		else if (arg === "--user") out.user = raw[++i]
		else if (arg === "--limit") out.limit = Number(raw[++i])
		else if (arg === "--batch") out.batch = Number(raw[++i])
		else if (arg === "--base-url") out.baseUrl = raw[++i]
		else if (arg === "--api-key") out.apiKey = raw[++i]
		else if (arg === "--model") out.model = raw[++i]
		else if (arg === "--dimensions") out.dimensions = Number(raw[++i])
		else if (arg === "--max-text-chars") out.maxTextChars = Number(raw[++i])
	}
	return out
}

function positiveInt(value) {
	const number = Number(value)
	return Number.isInteger(number) && number > 0 ? number : undefined
}

function listUsers() {
	if (!existsSync(USERS_DIR)) return []
	return readdirSync(USERS_DIR, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => sanitizeUserId(entry.name))
}

function sanitizeUserId(value) {
	return (
		String(value || "")
			.trim()
			.toLowerCase()
			.replace(/[^a-z0-9_-]+/g, "-")
			.replace(/^-+|-+$/g, "") || "user"
	)
}

function truncate(text, max) {
	return text.length <= max ? text : `${text.slice(0, max - 1).trim()}...`
}

function normalizeWhitespace(text) {
	return text.replace(/\s+/g, " ").trim()
}
