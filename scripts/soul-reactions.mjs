#!/usr/bin/env node
import Database from "better-sqlite3"
import { readFileSync } from "node:fs"
import { listConfiguredUserIdsWithSessionDb, sessionDbPath } from "./configured-users.mjs"

const DEFAULT_THRESHOLD = 100

function parseFlags(args) {
	const flags = new Map()
	for (let index = 0; index < args.length; index++) {
		const key = args[index]
		if (!key.startsWith("--")) continue
		const value = args[index + 1]
		if (value === undefined || value.startsWith("--")) throw new Error(`${key} requires a value`)
		flags.set(key.slice(2), value)
		index++
	}
	return flags
}

function optionalInt(value, fallback = undefined) {
	if (value === undefined) return fallback
	const number = Number(value)
	return Number.isFinite(number) ? Math.max(0, Math.floor(number)) : fallback
}

function withSessionDb(userId, options, fn) {
	const db = new Database(sessionDbPath(userId), options)
	try {
		return fn(db)
	} finally {
		db.close()
	}
}

function countPending() {
	let total = 0
	for (const userId of listConfiguredUserIdsWithSessionDb()) {
		total += withSessionDb(
			userId,
			{ readonly: true, fileMustExist: true },
			(db) => db.prepare("SELECT COUNT(*) AS count FROM reactions WHERE processed = 0").get().count,
		)
	}
	return total
}

function listPending(limit) {
	const rows = []
	for (const userId of listConfiguredUserIdsWithSessionDb()) {
		const userRows = withSessionDb(userId, { readonly: true, fileMustExist: true }, (db) => {
			const query = `
				SELECT r.type,
				       r.created_at AS reaction_created_at,
				       m.id AS message_id,
				       m.session_id,
				       m.content AS message_content
				FROM reactions r
				JOIN messages m ON m.id = r.message_id
				WHERE r.processed = 0
				ORDER BY r.created_at DESC
				${limit === undefined ? "" : "LIMIT ?"}
			`
			const reactions = limit === undefined ? db.prepare(query).all() : db.prepare(query).all(limit)
			const contextStmt = db.prepare(`
				SELECT role, content
				FROM messages
				WHERE session_id = ? AND id BETWEEN ? AND ?
				ORDER BY created_at ASC, id ASC
			`)
			return reactions.map((reaction) => ({
				user_id: userId,
				message_id: reaction.message_id,
				type: reaction.type,
				message_content: reaction.message_content,
				context_window: contextStmt.all(reaction.session_id, reaction.message_id - 5, reaction.message_id + 5),
				created_at: reaction.reaction_created_at,
			}))
		})
		rows.push(...userRows)
	}
	// created_at is only a sort key (most-recent-first across all users); it is not part of
	// the returned shape, so build the output explicitly rather than carrying then dropping it.
	return rows
		.sort((a, b) => b.created_at - a.created_at)
		.slice(0, limit ?? rows.length)
		.map((row) => ({
			user_id: row.user_id,
			message_id: row.message_id,
			type: row.type,
			message_content: row.message_content,
			context_window: row.context_window,
		}))
}

function markPendingProcessed(stdinText) {
	const payload = JSON.parse(stdinText)
	if (!Array.isArray(payload)) throw new Error("mark expects the fetched reactions JSON array on stdin")
	const byUser = new Map()
	for (const item of payload) {
		if (!item || typeof item !== "object" || Array.isArray(item)) continue
		const userId = typeof item.user_id === "string" ? item.user_id.trim() : ""
		const messageId = Number(item.message_id)
		if (!userId || !Number.isInteger(messageId)) continue
		const ids = byUser.get(userId) ?? []
		ids.push(messageId)
		byUser.set(userId, ids)
	}
	let updated = 0
	for (const userId of listConfiguredUserIdsWithSessionDb()) {
		const ids = [...new Set(byUser.get(userId) ?? [])]
		if (!ids.length) continue
		updated += withSessionDb(userId, { fileMustExist: true }, (db) => {
			const placeholders = ids.map(() => "?").join(",")
			return db
				.prepare(`UPDATE reactions SET processed = 1 WHERE processed = 0 AND message_id IN (${placeholders})`)
				.run(...ids).changes
		})
	}
	return updated
}

function readStdinText() {
	if (process.stdin.isTTY) return ""
	return readFileSync(0, "utf8").trim()
}

function main(argv) {
	const [command, ...args] = argv
	const flags = parseFlags(args)
	if (command === "count") {
		const count = countPending()
		const threshold = optionalInt(flags.get("threshold"), DEFAULT_THRESHOLD)
		return JSON.stringify(count >= threshold ? [{ count }] : [])
	}
	if (command === "list") {
		return JSON.stringify(listPending(optionalInt(flags.get("limit"))), null, 2)
	}
	if (command === "mark") {
		return JSON.stringify({ ok: true, updated: markPendingProcessed(readStdinText()) })
	}
	throw new Error("Usage: soul-reactions.mjs count|list|mark [--threshold N] [--limit N]")
}

try {
	console.log(main(process.argv.slice(2)))
} catch (err) {
	console.error(err instanceof Error ? err.message : String(err))
	process.exitCode = 1
}
