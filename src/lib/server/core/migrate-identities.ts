import Database from "better-sqlite3"
import { randomUUID } from "node:crypto"
import {
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	openSync,
	fsyncSync,
	closeSync,
} from "node:fs"
import { dirname, join } from "node:path"
import {
	identityDirectory,
	readIdentityRevision,
	writeIdentityRevision,
	type IdentityTarget,
	type IdentityVersion,
} from "./identity.ts"
import { assertRealDirectory } from "../files/atomic.ts"
import { DEFAULT_USER_ID } from "./users.ts"

interface LegacyRevision extends IdentityVersion {
	key: string
}

function unfinishedDirectory(directory: string): boolean {
	return readdirSync(directory, { withFileTypes: true }).every(
		(entry) => entry.isFile() && /^\d{6,}\.md\.[0-9a-f-]{36}\.tmp$/i.test(entry.name),
	)
}

/** Explicit, offline conversion only. Runtime never imports or reads the old identity database. */
export function migrateIdentities(root: string, options: { dryRun?: boolean; verify?: boolean } = {}) {
	const source = join(root, "app.sqlite")
	const db = new Database(source, { readonly: true, fileMustExist: true })
	let rows: LegacyRevision[]
	try {
		db.pragma("query_only = ON")
		rows = db
			.prepare("SELECT key,version,content,updated_at AS updatedAt FROM identity ORDER BY key,version")
			.all() as LegacyRevision[]
	} finally {
		db.close()
	}
	const usersRoot = join(root, "users")
	const users = new Set([DEFAULT_USER_ID, ...rows.map((row) => row.key)])
	if (existsSync(usersRoot))
		for (const entry of readdirSync(usersRoot, { withFileTypes: true }))
			if (entry.isDirectory()) users.add(entry.name)
	const profilesPath = join(root, "shared", "users.json")
	if (existsSync(profilesPath)) {
		const profiles = JSON.parse(readFileSync(profilesPath, "utf8")) as { users: { id: string }[] }
		for (const profile of profiles.users) users.add(profile.id)
	}
	const report: { user: string; target: IdentityTarget; versions: number; status: string }[] = []
	for (const user of [...users].sort()) {
		if (!/^[a-z0-9_][a-z0-9_-]*$/.test(user)) throw new Error(`Invalid legacy identity owner: ${user}`)
		if (user === "clara") continue // Generic autonomy reads the main user's SOUL.
		for (const target of ["soul", "user"] as const) {
			const revisions = rows
				.filter(
					(row) =>
						row.key === (target === "soul" ? "clara" : user) && (target === "soul" || user !== "clara"),
				)
				.map(({ key: _key, ...revision }) => revision)
			if (!revisions.length) continue
			const directory = identityDirectory(target, user, usersRoot)
			assertRealDirectory(directory)
			if (options.verify) {
				for (const revision of revisions) {
					const actual = readIdentityRevision(directory, revision.version)
					if (
						actual.version !== revision.version ||
						actual.updatedAt !== revision.updatedAt ||
						actual.content !== revision.content
					)
						throw new Error(
							`Migration mismatch: ${user}/${target} version ${revision.version}; destination was not changed`,
						)
				}
				report.push({ user, target, versions: revisions.length, status: "verified" })
				continue
			}
			if (existsSync(directory) && !unfinishedDirectory(directory)) {
				report.push({ user, target, versions: revisions.length, status: "preserved-existing" })
				continue
			}
			if (options.dryRun) {
				report.push({ user, target, versions: revisions.length, status: "would-migrate" })
				continue
			}
			const parent = dirname(directory)
			mkdirSync(parent, { recursive: true, mode: 0o700 })
			const temporary = `${directory}.${randomUUID()}.tmp`
			let interrupted: string | undefined
			try {
				for (const revision of revisions) writeIdentityRevision(temporary, revision)
				if (existsSync(directory)) {
					if (!unfinishedDirectory(directory))
						throw new Error(
							`Identity appeared during migration: ${user}/${target}; retry with Core stopped`,
						)
					interrupted = `${directory}.${randomUUID()}.interrupted`
					renameSync(directory, interrupted)
				}
				renameSync(temporary, directory)
				const fd = openSync(parent, "r")
				try {
					fsyncSync(fd)
				} finally {
					closeSync(fd)
				}
			} catch (error) {
				if (interrupted && !existsSync(directory)) renameSync(interrupted, directory)
				throw error
			} finally {
				rmSync(temporary, { recursive: true, force: true })
			}
			report.push({ user, target, versions: revisions.length, status: "migrated" })
		}
	}
	return report
}
