import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

function usersRoot() {
	return join(homedir(), ".clara", "users")
}

function listConfiguredUserIds() {
	const path = join(homedir(), ".clara", "shared", "users.json")
	if (!existsSync(path)) return []
	const raw = JSON.parse(readFileSync(path, "utf8"))
	if (!raw || typeof raw !== "object" || !Array.isArray(raw.users)) {
		throw new Error("users.json users must be an array")
	}
	const ids = raw.users.map((/** @type {unknown} */ entry, /** @type {number} */ index) => {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
			throw new Error(`users.json users[${index}] must be an object`)
		}
		const record = /** @type {{ id?: unknown }} */ (entry)
		const id = sanitizeUserId(record.id)
		if (!id) throw new Error(`users.json users[${index}].id is required`)
		return id
	})
	return [...new Set(ids)].sort((a, b) => a.localeCompare(b))
}

/** @param {unknown} value */
function sanitizeUserId(value) {
	if (typeof value !== "string") return ""
	return value
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "")
}

export function listConfiguredUserIdsWithChats() {
	return listConfiguredUserIds().filter((userId) => existsSync(join(usersRoot(), userId, "chats")))
}
