#!/usr/bin/env node
import { stdin as input } from "node:process"
import { existsSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import {
	listChatMemoryReviewCandidates,
	markChatMemoryReviewed,
} from "../src/lib/server/chat/memory-review.ts"
import { getSessionsHandle } from "../src/lib/server/core/user-db.ts"

/**
 * @typedef {{
 *   listChatMemoryReviewCandidates?: (options: {
 *     limit?: number;
 *     windowMessages?: number;
 *     olderThanMinutes?: number;
 *   }) => unknown[];
 *   markChatMemoryReviewed?: (sessionId: string, throughMessageId: number) => void;
 *   listUserIds?: () => string[];
 * }} ChatMemoryReviewDeps
 */

/** @param {string[]} args */
function parseFlags(args) {
	/** @type {Map<string, string>} */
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

/** @param {unknown} value */
function optionalNumber(value) {
	if (value === undefined) return undefined
	const number = Number(value)
	return Number.isFinite(number) ? number : undefined
}

function usersRoot() {
	return join(homedir(), ".clara", "users")
}

/** @param {string} userId */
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

async function readStdin() {
	const chunks = []
	for await (const chunk of input) chunks.push(chunk)
	return Buffer.concat(chunks).toString("utf8").trim()
}

/**
 * @param {string | undefined} command
 * @param {string[]} args
 * @param {string} stdinText
 * @param {ChatMemoryReviewDeps} deps
 */
export function runChatMemoryReviewCommand(command, args, stdinText = "", deps = {}) {
	const list = deps.listChatMemoryReviewCandidates ?? listChatMemoryReviewCandidates
	const mark = deps.markChatMemoryReviewed ?? markChatMemoryReviewed
	const flags = parseFlags(args)

	if (command === "list") {
		const limit = optionalNumber(flags.get("limit"))
		const userIds = deps.listUserIds?.() ?? listUserIds()
		const candidates = userIds.flatMap((userId) => {
			/** @type {Record<string, unknown>} */
			const options = {
				limit,
				windowMessages: optionalNumber(flags.get("window-messages")),
				olderThanMinutes: optionalNumber(flags.get("older-than-minutes")),
			}
			if (!deps.listChatMemoryReviewCandidates) options.stmts = getSessionsHandle(userId).stmts
			return list(options).map((candidate) => Object.assign({ user_id: userId }, candidate))
		})
		return JSON.stringify(candidates.slice(0, limit ?? candidates.length), null, 2)
	}

	if (command === "mark") {
		const payload = stdinText
			? JSON.parse(stdinText)
			: {
				session_id: flags.get("session-id"),
				through_message_id: optionalNumber(flags.get("through-message-id")),
			}
		const sessionId = String(payload.session_id ?? "").trim()
		const userId = String(payload.user_id ?? "").trim()
		const throughMessageId = Number(payload.through_message_id)
		if (!userId) throw new Error("user_id is required")
		if (deps.markChatMemoryReviewed) {
			mark(sessionId, throughMessageId)
		} else {
			mark(sessionId, throughMessageId, { stmts: getSessionsHandle(userId).stmts })
		}
		return JSON.stringify({
			ok: true,
			user_id: userId,
			session_id: sessionId,
			through_message_id: Math.floor(throughMessageId),
		})
	}

	throw new Error("Usage: chat-memory-review.mjs list|mark [options]")
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	const command = process.argv[2]
	const args = process.argv.slice(3)
	try {
		const stdinText = command === "mark" ? await readStdin() : ""
		console.log(runChatMemoryReviewCommand(command, args, stdinText))
	} catch (err) {
		console.error(err instanceof Error ? err.message : String(err))
		process.exitCode = 1
	}
}
