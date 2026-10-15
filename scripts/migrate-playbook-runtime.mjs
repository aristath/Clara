#!/usr/bin/env node
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { migratePlaybookRuntime } from "../src/lib/server/playbooks/runtime-files/migrate.ts"

const args = process.argv.slice(2)
if (args.includes("--help")) {
	console.log(
		"Usage: node scripts/migrate-playbook-runtime.mjs [--root ~/.clara] [--dry-run | --verify]\nStop Core and playbook writers before cutover. SQLite is read-only. Original SQLite and existing settings files are preserved. Verify before starting the new Core.",
	)
	process.exit(0)
}
let root = join(homedir(), ".clara"),
	dryRun = false,
	verify = false
for (let i = 0; i < args.length; i++) {
	if (args[i] === "--root") {
		const value = args[++i]
		if (!value || value.startsWith("--")) throw new Error("Missing --root value")
		root = resolve(value)
	} else if (args[i] === "--dry-run") dryRun = true
	else if (args[i] === "--verify") verify = true
	else throw new Error(`Unknown option: ${args[i]}`)
}
if (dryRun && verify) throw new Error("Choose --dry-run or --verify")
console.log(JSON.stringify(migratePlaybookRuntime(root, { dryRun, verify })))
