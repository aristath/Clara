#!/usr/bin/env node
import { readdirSync } from "node:fs"
import { createHash } from "node:crypto"
import { parseArgs } from "node:util"

const { values } = parseArgs({
	options: { "dry-run": { type: "boolean" }, verify: { type: "boolean" }, home: { type: "string" } },
})
if (values.home) process.env.HOME = values.home
const { USERS_DIR } = await import("../src/lib/server/core/paths.ts")
const { readIdentity, identityOwner, migrateSoulModules, nextIdentityVersion } =
	await import("../src/lib/server/core/identity.ts")
const hash = (text) => createHash("sha256").update(text).digest("hex")
const owners = new Set(
	readdirSync(USERS_DIR, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => identityOwner("soul", entry.name)),
)
for (const owner of [...owners].sort()) {
	const before = readIdentity("soul", owner)
	if (!before) {
		console.log(JSON.stringify({ owner, status: "missing" }))
		continue
	}
	if (values.verify) {
		if (!before.soulDefinition || before.version !== nextIdentityVersion("soul", owner) - 1)
			throw new Error(`SOUL ${owner} is not a complete modular revision`)
		console.log(
			JSON.stringify({ owner, status: "verified", version: before.version, sha256: hash(before.content) }),
		)
		continue
	}
	if (values["dry-run"]) {
		console.log(
			JSON.stringify({
				owner,
				status: before.soulDefinition ? "already-modular" : "would-migrate",
				version: before.version,
				sha256: hash(before.content),
			}),
		)
		continue
	}
	const result = migrateSoulModules(owner)
	const after = readIdentity("soul", owner)
	if (!after || after.content !== before.content)
		throw new Error(`SOUL ${owner} changed during migration verification`)
	console.log(JSON.stringify({ owner, ...result, sha256: hash(after.content) }))
}
