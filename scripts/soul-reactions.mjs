#!/usr/bin/env node
import Database from "better-sqlite3"
import { existsSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

const DEFAULT_THRESHOLD = 100
const DEFAULT_LIMIT = 200

function usersRoot() {
	return join(homedir(), ".clara", "users")
}

function sessionDbPath(userId) {
	return join(usersRoot(), userId, ".sessions.sqlite")
}

function listUserIds() {
	const root = usersRoot()
	if (!existsSync(root)) return []
	return readdirSync(root, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name)
		.filter((name) => /^[a-z0-9_-]+$/i.test(name) && existsSync(sessionDbPath(name)))
		.sort((a, b) => a.localeCompare(b))
}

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

function optionalInt(value, fallback) {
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
	for (const userId of listUserIds()) {
		total += withSessionDb(userId, { readonly: true, fileMustExist: true }, (db) => (
			db.prepare("SELECT COUNT(*) AS count FROM reactions WHERE processed = 0").get().count
		))
	}
	return total
}

function listPending(limit) {
	const rows = []
	for (const userId of listUserIds()) {
		const userRows = withSessionDb(userId, { readonly: true, fileMustExist: true }, (db) => {
			const reactions = db.prepare(`
				SELECT r.type,
				       r.created_at AS reaction_created_at,
				       m.id AS message_id,
				       m.session_id,
				       m.content AS message_content
				FROM reactions r
				JOIN messages m ON m.id = r.message_id
				WHERE r.processed = 0
				ORDER BY r.created_at DESC
				LIMIT ?
			`).all(limit)
			const contextStmt = db.prepare(`
				SELECT role, content
				FROM messages
				WHERE session_id = ? AND id BETWEEN ? AND ?
				ORDER BY created_at ASC, id ASC
			`)
			return reactions.map((reaction) => ({
				user_id: userId,
				type: reaction.type,
				message_content: reaction.message_content,
				context_window: contextStmt.all(reaction.session_id, reaction.message_id - 5, reaction.message_id + 5),
				created_at: reaction.reaction_created_at,
			}))
		})
		rows.push(...userRows)
	}
	return rows
		.sort((a, b) => b.created_at - a.created_at)
		.slice(0, limit)
		.map(({ created_at: _createdAt, ...row }) => row)
}

function markPendingProcessed() {
	let updated = 0
	for (const userId of listUserIds()) {
		updated += withSessionDb(userId, { fileMustExist: true }, (db) => (
			db.prepare("UPDATE reactions SET processed = 1 WHERE processed = 0").run().changes
		))
	}
	return updated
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
		return JSON.stringify(listPending(optionalInt(flags.get("limit"), DEFAULT_LIMIT)), null, 2)
	}
	if (command === "mark") {
		return JSON.stringify({ ok: true, updated: markPendingProcessed() })
	}
	throw new Error("Usage: soul-reactions.mjs count|list|mark [--threshold N] [--limit N]")
}

try {
	console.log(main(process.argv.slice(2)))
} catch (err) {
	console.error(err instanceof Error ? err.message : String(err))
	process.exitCode = 1
}
