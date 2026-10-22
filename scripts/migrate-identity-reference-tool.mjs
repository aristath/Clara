#!/usr/bin/env node
// Offline conversion of the shipped reference selector's local override. Dry-run by default.
import { existsSync, lstatSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { homedir } from "node:os"
import { assertRealDirectory, writeAtomicFile } from "../src/lib/server/files/atomic.ts"
const args = process.argv.slice(2)
let root = join(homedir(), ".clara")
let apply = false
for (let i = 0; i < args.length; i++) {
	if (args[i] === "--apply") apply = true
	else if (args[i] === "--root") {
		const value = args[++i]
		if (!value || value.startsWith("--")) throw new Error("Missing --root value")
		root = resolve(value)
	} else throw new Error(`Unknown option: ${args[i]}`)
}
const path = join(root, "playbooks", "identity-seeds", "playbook.js")
assertRealDirectory(join(path, ".."))
if (!existsSync(path)) {
	if (lstatSync(path, { throwIfNoEntry: false })) throw new Error("Reference selector must be a regular file")
	console.log(JSON.stringify({ status: "not-needed" }))
} else {
	if (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink())
		throw new Error("Reference selector must be a regular file")
	const original = readFileSync(path, "utf8")
	const pattern =
		/toolResult\("call_(?:slm|subconcious)",\s*\{\s*prompt:\s*prepared\.prompt,\s*temperature:\s*0,\s*thinking:\s*false,\s*max_tokens:\s*512,?\s*\}\)/g
	const next = original.replace(pattern, 'toolResult("select_identity_references", { prompt: prepared.prompt })')
	if (/\bcall_(?:slm|subconcious)\b/.test(next))
		throw new Error(
			"Local reference selector differs from the known mechanical call; review it before deployment. No files changed.",
		)
	if (next === original) console.log(JSON.stringify({ status: "not-needed" }))
	else {
		if (apply) {
			const backup = join(root, "shared", "private-thinking-migration-backups", "identity-seeds-playbook.js")
			if (!existsSync(backup)) writeAtomicFile(backup, original, true)
			writeAtomicFile(path, next)
		}
		console.log(JSON.stringify({ status: apply ? "migrated" : "would-migrate" }))
	}
}
