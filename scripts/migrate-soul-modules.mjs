#!/usr/bin/env node
import { constants, closeSync, lstatSync, openSync, readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { createHash } from "node:crypto"
import { parseArgs } from "node:util"

const { values } = parseArgs({
	options: {
		"dry-run": { type: "boolean" },
		verify: { type: "boolean" },
		home: { type: "string" },
		user: { type: "string" },
		"subconscious-dir": { type: "string" },
	},
})
if (values.home) process.env.HOME = values.home
if (values["subconscious-dir"] && !values.user) throw new Error("--subconscious-dir requires --user")
const { USERS_DIR } = await import("../src/lib/server/core/paths.ts")
const { readIdentity, identityOwner, migrateSoulModules, nextIdentityVersion } =
	await import("../src/lib/server/core/identity.ts")
const { coreSoul, composeSoul, isolateSoulDefinition, isSubconsciousModule, SOUL_MODES } =
	await import("../packages/clara-shared/src/soul.ts")
const hash = (text) => createHash("sha256").update(text).digest("hex")
const imports = {}
if (values["subconscious-dir"]) {
	for (const name of readdirSync(values["subconscious-dir"]).filter(isSubconsciousModule)) {
		const path = join(values["subconscious-dir"], name)
		if (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink())
			throw new Error(`Import ${name} must be a regular file`)
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
		try {
			imports[name] = readFileSync(fd, "utf8")
		} finally {
			closeSync(fd)
		}
	}
	if (!Object.keys(imports).length) throw new Error("No SOUL-NAME-SUBCONSCIOUS.md files found for import")
}
const owners = new Set(
	values.user
		? [identityOwner("soul", values.user)]
		: readdirSync(USERS_DIR, { withFileTypes: true })
				.filter((entry) => entry.isDirectory())
				.map((entry) => identityOwner("soul", entry.name)),
)
for (const owner of [...owners].sort()) {
	const before = readIdentity("soul", owner)
	if (!before) {
		if (Object.keys(imports).length) throw new Error(`SOUL ${owner} is missing; cannot import`)
		console.log(JSON.stringify({ owner, status: "missing" }))
		continue
	}
	const definition = before.soulDefinition ?? coreSoul(before.content)
	const planned = isolateSoulDefinition(definition)
	Object.assign(planned.modules, imports)
	const isolated = isolateSoulDefinition(planned)
	const unchanged = JSON.stringify(definition) === JSON.stringify(isolated)
	const contexts = Object.fromEntries(SOUL_MODES.map((mode) => [mode, hash(composeSoul(isolated, mode))]))
	const imported = Object.fromEntries(Object.entries(imports).map(([name, text]) => [name, hash(text)]))
	if (values.verify) {
		if (!before.soulDefinition || !unchanged || before.version !== nextIdentityVersion("soul", owner) - 1)
			throw new Error(`SOUL ${owner} is not a complete isolated revision matching the imports`)
		console.log(
			JSON.stringify({
				owner,
				status: "verified",
				version: before.version,
				sha256: hash(before.content),
				contexts,
				imported,
			}),
		)
		continue
	}
	if (values["dry-run"]) {
		console.log(
			JSON.stringify({
				owner,
				status: before.soulDefinition && unchanged ? "already-modular" : "would-migrate",
				version: before.version,
				sha256: hash(before.content),
				contexts,
				imported,
			}),
		)
		continue
	}
	const result = migrateSoulModules(owner, imports)
	const after = readIdentity("soul", owner)
	if (
		!after?.soulDefinition ||
		hash(after.content) !== hash(before.content) ||
		SOUL_MODES.some((mode) => hash(composeSoul(after.soulDefinition, mode)) !== contexts[mode]) ||
		Object.entries(definition.modules).some(
			([name, text]) => after.soulDefinition.modules[name] !== (imports[name] ?? text),
		)
	)
		throw new Error(`SOUL ${owner} changed unexpectedly during migration verification`)
	for (const [name, text] of Object.entries(imports))
		if (after.soulDefinition.modules[name] !== text) throw new Error(`Imported ${name} changed during publication`)
	console.log(JSON.stringify({ owner, ...result, sha256: hash(after.content), contexts, imported }))
}
