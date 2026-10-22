#!/usr/bin/env node
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { migrateContextSettings } from "../src/lib/server/core/migrate-context-settings.ts"

const args = process.argv.slice(2)
if (args.includes("--help")) {
	console.log(
		"Usage: node scripts/migrate-context-settings.mjs [--root ~/.clara] [--source-user user-1] [--apply]\nDry-run by default. Stop Core and settings writers before --apply. Conflicts require an explicit source profile; its supplied fields win, then existing shared fields, then other agreeing values. Original files are backed up privately before conversion.",
	)
	process.exit(0)
}
let root = join(homedir(), ".clara")
let sourceUser
let apply = false
for (let i = 0; i < args.length; i++) {
	if (args[i] === "--apply") apply = true
	else if (args[i] === "--root" || args[i] === "--source-user") {
		const flag = args[i]
		const value = args[++i]
		if (!value || value.startsWith("--")) throw new Error(`Missing ${flag} value`)
		if (flag === "--root") root = resolve(value)
		else sourceUser = value
	} else throw new Error(`Unknown option: ${args[i]}`)
}
console.log(JSON.stringify(migrateContextSettings(root, { apply, sourceUser })))
