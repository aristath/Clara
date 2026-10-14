#!/usr/bin/env node
import Database from "better-sqlite3"
import { existsSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { migrateChatRuntimeRecords } from "../src/lib/server/chat/migrate-runtime-records.ts"

let root = join(homedir(), ".clara")
let verify = false
const args = process.argv.slice(2)
for (let i = 0; i < args.length; i++) {
	if (args[i] === "--root" && args[i + 1]) root = resolve(args[++i])
	else if (args[i] === "--verify") verify = true
	else if (args[i] === "--help") {
		console.log(
			"Usage: node scripts/migrate-chat-records.mjs [--root ~/.clara] [--verify]\nStop Core before exporting remaining tool-result and checkpoint records. All source databases remain read-only and unchanged.",
		)
		process.exit(0)
	} else throw new Error(`Unknown or incomplete option: ${args[i]}`)
}
for (const user of readdirSync(join(root, "users"), { withFileTypes: true }).filter((entry) => entry.isDirectory())) {
	const directory = join(root, "users", user.name)
	const source = join(directory, ".state.sqlite")
	if (!existsSync(source)) continue
	const database = new Database(source, { readonly: true, fileMustExist: true })
	try {
		database.exec("BEGIN")
		const records = migrateChatRuntimeRecords(database, join(directory, "chats"), root, verify)
		database.exec("COMMIT")
		console.log(JSON.stringify({ user: user.name, records, verified: verify }))
	} finally {
		database.close()
	}
}
