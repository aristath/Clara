#!/usr/bin/env node
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { migrateDeviceSettings } from "../src/lib/server/core/migrate-device-settings.ts"

const args = process.argv.slice(2)
if (args.includes("--help")) {
	console.log(
		"Usage: node scripts/migrate-device-settings.mjs [--root ~/.clara] [--dry-run | --verify]\nStop Core and manual settings writers before migration. SQLite is read-only; existing destination files are never overwritten. Run --verify before starting the new Core.",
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
console.log(JSON.stringify(migrateDeviceSettings(root, { dryRun, verify })))
