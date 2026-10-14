#!/usr/bin/env node
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { migrateMediaMetadata } from "../src/lib/server/core/migrate-media-metadata.ts"

const args = process.argv.slice(2)
if (args.includes("--help")) {
	console.log(
		"Usage: node scripts/migrate-media-metadata.mjs [--root ~/.clara] [--dry-run | --verify]\nStop Core and other metadata writers before cutover. SQLite remains untouched. Completed migrations never re-import deleted assets.",
	)
	process.exit(0)
}
let root = join(homedir(), ".clara")
let dryRun = false,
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
console.log(JSON.stringify(migrateMediaMetadata(root, { dryRun, verify })))
