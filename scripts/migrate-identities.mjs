#!/usr/bin/env node
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { migrateIdentities } from "../src/lib/server/core/migrate-identities.ts"

const args = process.argv.slice(2)
if (args.includes("--help")) {
	console.log(
		"Usage: node scripts/migrate-identities.mjs [--root ~/.clara] [--dry-run | --verify]\nStop Core and manual SOUL updates before conversion. The source database is read-only. Existing destination identities are never overwritten. All login profiles and the configured main user are included; generic autonomy shares the main user's SOUL.",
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
for (const entry of migrateIdentities(root, { dryRun, verify })) console.log(JSON.stringify(entry))
