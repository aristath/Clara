#!/usr/bin/env node
import { readdirSync, existsSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { migrateChatDatabase } from "../src/lib/server/chat/migrate.ts"

import { migrateUserStateDatabase } from "../src/lib/server/chat/migrate-state.ts"

const args = process.argv.slice(2)
if (args.includes("--help")) {
	console.log(
		"Usage: node scripts/migrate-chats.mjs [--root ~/.clara] [--user ID] [--dry-run | --verify]\nDefaults to ALL users, including archived, private and internal conversations. Source databases are opened read-only. Existing destination files must match exactly; none are overwritten. Quiesce chat writes before migration.",
	)
	process.exit(0)
}
let root = join(homedir(), ".clara")
let user
let dryRun = false
let verifyOnly = false
for (let index = 0; index < args.length; index++) {
	const arg = args[index]
	if (arg === "--root" || arg === "--user") {
		const value = args[++index]
		if (!value || value.startsWith("--")) throw new Error(`Missing value for ${arg}`)
		if (arg === "--root") root = resolve(value)
		else {
			if (!/^[a-zA-Z0-9_-]{1,180}$/.test(value)) throw new Error("Invalid user ID")
			user = value
		}
	} else if (arg === "--dry-run") dryRun = true
	else if (arg === "--verify") verifyOnly = true
	else throw new Error(`Unknown option: ${arg}`)
}
if (dryRun && verifyOnly) throw new Error("Choose either --dry-run or --verify")
const usersRoot = join(root, "users")
const users = user
	? [user]
	: readdirSync(usersRoot, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name)
			.sort()
for (const id of users) {
	const directory = join(usersRoot, id)
	const source = join(directory, ".sessions.sqlite")
	if (!existsSync(source)) continue
	const report = migrateChatDatabase(source, join(directory, "chats"), { dryRun, verifyOnly })
	if (!dryRun && !verifyOnly) await migrateUserStateDatabase(source, join(directory, ".state.sqlite"))
	console.log(JSON.stringify({ user: id, ...report }))
}
