#!/usr/bin/env node
import Database from "better-sqlite3"
import { createHash } from "node:crypto"
import { homedir } from "node:os"
import { join } from "node:path"
import { existsSync, readdirSync } from "node:fs"

const DEFAULT_BASE_URL = process.env.MEM0_EMBEDDING_BASE_URL || "http://127.0.0.1:8091/v1"
const DEFAULT_API_KEY = process.env.MEM0_EMBEDDING_API_KEY || process.env.OPENAI_API_KEY || "local"
const DEFAULT_MODEL = process.env.MEM0_EMBEDDING_MODEL || "ibm-granite/granite-embedding-311m-multilingual-r2"
const ASSISTANT_DIR = process.env.ASSISTANT_DIR || join(homedir(), ".assistant")
const USERS_DIR = join(ASSISTANT_DIR, "users")
const MIN_TEXT_LENGTH = 12
const DEFAULT_MAX_TEXT_CHARS = 1200

const args = parseArgs(process.argv.slice(2))
const users = args.allUsers ? listUsers() : [args.user || process.env.ASSISTANT_USER || "user-1"]
const limit = Number.isFinite(args.limit) ? args.limit : 0
const batchSize = Number.isFinite(args.batch) ? Math.max(1, Math.min(128, args.batch)) : 16
const maxTextChars = Number.isFinite(args.maxTextChars) ? Math.max(200, args.maxTextChars) : DEFAULT_MAX_TEXT_CHARS
const baseUrl = (args.baseUrl || DEFAULT_BASE_URL).replace(/\/$/, "")
const apiKey = args.apiKey || DEFAULT_API_KEY
const model = args.model || DEFAULT_MODEL

let totalIndexed = 0
let totalSkipped = 0

for (const user of users) {
	const dbPath = join(USERS_DIR, sanitizeUserId(user), ".sessions.sqlite")
	if (!existsSync(dbPath)) {
		console.warn(`[${user}] skipped: ${dbPath} does not exist`)
		continue
	}
	const result = await indexUser(dbPath, { user, limit, batchSize, maxTextChars, baseUrl, apiKey, model })
	totalIndexed += result.indexed
	totalSkipped += result.skipped
}

console.log(`Done. indexed=${totalIndexed} skipped=${totalSkipped}`)

async function indexUser(dbPath, config) {
	const db = new Database(dbPath)
	db.pragma("journal_mode = WAL")
	db.pragma("foreign_keys = ON")
	ensureSchema(db)
	try {
		const rows = db.prepare(`
			SELECT m.id, m.content, e.content_hash AS embedding_hash, e.model
			FROM messages m
			JOIN sessions s ON s.id = m.session_id
			LEFT JOIN message_embeddings e ON e.message_id = m.id
			ORDER BY m.id ASC
			${config.limit > 0 ? "LIMIT ?" : ""}
		`).all(...(config.limit > 0 ? [config.limit] : []))

		const candidates = rows
			.map((row) => ({ row, text: truncate(messageText(row.content), config.maxTextChars), hash: messageHash(row.content) }))
			.filter((item) => item.text.length >= MIN_TEXT_LENGTH && (item.row.embedding_hash !== item.hash || item.row.model !== config.model))

		let indexed = 0
		for (let offset = 0; offset < candidates.length; offset += config.batchSize) {
			const batch = candidates.slice(offset, offset + config.batchSize)
			const vectors = await embedBatch(batch.map((item) => item.text), config)
			const now = Date.now()
			const tx = db.transaction(() => {
				for (let i = 0; i < batch.length; i++) {
					const vector = vectors[i]
					if (!Array.isArray(vector) || vector.length === 0) continue
					db.prepare(`
						INSERT INTO message_embeddings (message_id, model, dim, embedding, content_hash, created_at)
						VALUES (?, ?, ?, ?, ?, ?)
						ON CONFLICT(message_id) DO UPDATE SET
							model = excluded.model,
							dim = excluded.dim,
							embedding = excluded.embedding,
							content_hash = excluded.content_hash,
							created_at = excluded.created_at
					`).run(batch[i].row.id, config.model, vector.length, vectorToBuffer(vector), batch[i].hash, now)
					indexed++
				}
			})
			tx()
			console.log(`[${config.user}] indexed ${Math.min(offset + batch.length, candidates.length)}/${candidates.length}`)
		}
		const skipped = rows.length - indexed
		console.log(`[${config.user}] indexed=${indexed} skipped=${skipped}`)
		return { indexed, skipped }
	} finally {
		db.close()
	}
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

async function embedTexts(texts, config) {
	const res = await fetch(`${config.baseUrl}/embeddings`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${config.apiKey}`,
		},
		body: JSON.stringify({ model: config.model, input: texts }),
	})
	if (!res.ok) throw new Error(`Embedding request failed with ${res.status}: ${await res.text()}`)
	const payload = await res.json()
	return (payload.data || []).map((item) => item.embedding || [])
}

async function embedBatch(texts, config) {
	try {
		return await embedTexts(texts, config)
	} catch (err) {
		if (texts.length === 1) throw err
		const mid = Math.ceil(texts.length / 2)
		const left = await embedBatch(texts.slice(0, mid), config)
		const right = await embedBatch(texts.slice(mid), config)
		return [...left, ...right]
	}
}

function messageText(content) {
	return displayText(parseStoredContent(content))
}

function messageHash(content) {
	return createHash("sha256").update(messageText(content)).digest("hex")
}

function parseStoredContent(value) {
	const trimmed = String(value ?? "").trim()
	if (trimmed.startsWith("{")) {
		try { return normalizeContent(JSON.parse(trimmed)) } catch {}
	}
	return { version: 1, parts: trimmed ? [{ type: "text", text: trimmed }] : [] }
}

function normalizeContent(value) {
	if (value && typeof value === "object" && Array.isArray(value.parts)) {
		return { version: 1, parts: value.parts }
	}
	return { version: 1, parts: [] }
}

function displayText(content) {
	return (content.parts || []).map((part) => {
		if (part.type === "text") return String(part.text ?? "")
		if (part.type === "image") return `[Image: ${part.alt || part.filename || "image"}]`
		return ""
	}).filter(Boolean).join("\n").replace(/\s+/g, " ").trim()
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
		else if (arg === "--max-text-chars") out.maxTextChars = Number(raw[++i])
	}
	return out
}

function listUsers() {
	if (!existsSync(USERS_DIR)) return []
	return readdirSync(USERS_DIR, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => sanitizeUserId(entry.name))
}

function sanitizeUserId(value) {
	return String(value || "").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "user"
}

function truncate(text, max) {
	return text.length <= max ? text : `${text.slice(0, max - 1).trim()}...`
}
