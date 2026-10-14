#!/usr/bin/env node
import { chatStore } from "../src/lib/server/chat/file-store.ts"
import { readFileSync } from "node:fs"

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

function pendingRows(userId) {
	return [userId]
		.flatMap((userId) =>
			chatStore(userId)
				.list()
				.flatMap((chat) =>
					chat.messages
						.filter((m) => m.reaction && !m.reaction_processed)
						.map((m) => ({
							user_id: userId,
							message_id: m.id,
							type: m.reaction,
							message_content: JSON.stringify(m.content),
							context_window: chat.messages
								.filter((c) => c.id >= m.id - 5 && c.id <= m.id + 5)
								.map((c) => ({ role: c.role, content: JSON.stringify(c.content) })),
							created_at: m.reaction_created_at ?? m.created_at,
						})),
				),
		)
		.sort((a, b) => b.created_at - a.created_at)
}
function countPending(userId) {
	return pendingRows(userId).length
}
function listPending(userId, limit) {
	return pendingRows(userId)
		.slice(0, limit)
		.map(({ created_at: _, ...row }) => row)
}
function markPendingProcessed(userId, stdinText) {
	const payload = JSON.parse(stdinText)
	if (!Array.isArray(payload)) throw new Error("mark expects the fetched reactions JSON array on stdin")
	let updated = 0
	for (const item of payload) {
		if (item?.user_id !== userId || !Number.isSafeInteger(item.message_id)) continue
		const files = chatStore(item.user_id),
			found = files.findMessage(item.message_id)
		if (!found?.message.reaction || found.message.reaction_processed) continue
		// A reaction changed since listing must remain pending for the next review.
		if (item.type !== found.message.reaction || item.message_content !== JSON.stringify(found.message.content))
			continue
		files.updateMessage(found.chat.metadata.id, item.message_id, (m) => {
			m.reaction_processed = true
		})
		updated++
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
	const userId = flags.get("user")
	if (!userId || !/^[a-z0-9_][a-z0-9_-]*$/.test(userId)) throw new Error("Provide --user with the owning profile ID")
	if (command === "count") {
		const count = countPending(userId)
		const threshold = optionalInt(flags.get("threshold"), DEFAULT_THRESHOLD)
		return JSON.stringify(count >= threshold ? [{ count }] : [])
	}
	if (command === "list") {
		return JSON.stringify(listPending(userId, optionalInt(flags.get("limit"))), null, 2)
	}
	if (command === "mark") {
		return JSON.stringify({ ok: true, updated: markPendingProcessed(userId, readStdinText()) })
	}
	throw new Error("Usage: soul-reactions.mjs count|list|mark --user ID [--threshold N] [--limit N]")
}

try {
	console.log(main(process.argv.slice(2)))
} catch (err) {
	console.error(err instanceof Error ? err.message : String(err))
	process.exitCode = 1
}
