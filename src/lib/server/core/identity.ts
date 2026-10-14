import { createHash } from "node:crypto"
import { constants, closeSync, existsSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync } from "node:fs"
import { basename, dirname, join, relative, resolve } from "node:path"
import type { Identity, IdentityTarget, IdentityVersion } from "@clara/shared"
import { CLARA_SCOPE_ID, USERS_DIR } from "./paths.ts"
import { currentUserId, DEFAULT_USER_ID, requireUserId } from "./users.ts"
import { appRoot } from "./app-root.ts"
import { assertRealDirectory, writeAtomicFile } from "../files/atomic.ts"
import { publishSyncAvailable } from "../sync/change-signal.ts"

export type { Identity, IdentityTarget, IdentityVersion }

/** Generic autonomy shares the main user's SOUL without sharing their USER document. */
export function identityOwner(target: IdentityTarget, userId = currentUserId()): string {
	const owner = requireUserId(userId)
	return target === "soul" && owner === CLARA_SCOPE_ID ? DEFAULT_USER_ID : owner
}

export class IdentityConflictError extends Error {
	readonly status = 409
	readonly body: { message: string }
	constructor() {
		super(
			"Identity changed since this edit started. Your draft is retained; reload the current identity before saving again.",
		)
		this.body = { message: this.message }
	}
}

export function identityDirectory(target: IdentityTarget, userId = currentUserId(), usersRoot = USERS_DIR): string {
	if (target !== "soul" && target !== "user") throw new Error("Identity target must be soul or user")
	return join(usersRoot, identityOwner(target, userId), "identity", target)
}

function revisionNumbers(directory: string): number[] {
	assertRealDirectory(directory)
	if (!existsSync(directory)) return []
	return readdirSync(directory)
		.filter((name) => /^\d{6,}\.md$/.test(name))
		.map((name) => Number(name.slice(0, -3)))
		.filter((version) => Number.isSafeInteger(version) && version > 0)
		.sort((a, b) => b - a)
}

const digest = (content: string) => createHash("sha256").update(content).digest("hex")
const revisionPath = (directory: string, version: number) => join(directory, `${String(version).padStart(6, "0")}.md`)

/** Damaged revisions still occupy their numbers; clients must not infer this from the readable history. */
export function nextIdentityVersion(target: IdentityTarget, userId = currentUserId()): number {
	return (revisionNumbers(identityDirectory(target, userId))[0] ?? 0) + 1
}

export function readIdentityRevision(directory: string, version: number): IdentityVersion {
	const path = revisionPath(directory, version)
	if (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink())
		throw new Error("Identity revisions must be regular files")
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
	let text: string
	try {
		text = readFileSync(fd, "utf8")
	} finally {
		closeSync(fd)
	}
	const end = text.indexOf("\n---\n", 4)
	if (!text.startsWith("---\n") || end < 0) throw new Error("Identity metadata is unreadable")
	const metadata = JSON.parse(text.slice(4, end)) as { version?: unknown; updatedAt?: unknown; sha256?: unknown }
	const content = text.slice(end + 5)
	if (
		metadata.version !== version ||
		!Number.isSafeInteger(metadata.updatedAt) ||
		(metadata.updatedAt as number) < 0 ||
		metadata.sha256 !== digest(content)
	)
		throw new Error("Identity revision is incomplete or damaged")
	return { version, updatedAt: metadata.updatedAt as number, content }
}

/** Used by migration too: one complete revision, published without overwriting history. */
export function writeIdentityRevision(directory: string, revision: IdentityVersion): void {
	if (
		!Number.isSafeInteger(revision.version) ||
		revision.version < 1 ||
		!Number.isSafeInteger(revision.updatedAt) ||
		revision.updatedAt < 0 ||
		typeof revision.content !== "string"
	)
		throw new Error("Invalid identity revision")
	const { content, ...metadata } = revision
	writeAtomicFile(
		revisionPath(directory, revision.version),
		`---\n${JSON.stringify({ ...metadata, sha256: digest(content) })}\n---\n${content}`,
		true,
	)
}

/** Damaged revisions remain on disk; a readable predecessor keeps the identity available. */
export function listIdentityVersions(target: IdentityTarget, userId = currentUserId()): IdentityVersion[] {
	const directory = identityDirectory(target, userId)
	const numbers = revisionNumbers(directory)
	const versions: IdentityVersion[] = []
	for (const version of numbers) {
		try {
			versions.push(readIdentityRevision(directory, version))
		} catch (error) {
			console.warn(
				`Identity ${userId}/${target} revision ${version} needs repair:`,
				error instanceof Error ? error.message : String(error),
			)
		}
	}
	if (numbers.length && !versions.length)
		throw new Error(`Identity ${userId}/${target} has no readable revisions; existing files were preserved`)
	return versions
}

export function readIdentity(target: IdentityTarget, userId = currentUserId()): IdentityVersion | null {
	const directory = identityDirectory(target, userId)
	const numbers = revisionNumbers(directory)
	for (const version of numbers) {
		try {
			return readIdentityRevision(directory, version)
		} catch (error) {
			console.warn(
				`Identity ${userId}/${target} revision ${version} needs repair:`,
				error instanceof Error ? error.message : String(error),
			)
		}
	}
	if (numbers.length)
		throw new Error(`Identity ${userId}/${target} has no readable revisions; existing files were preserved`)
	return null
}

/** Chat can continue without a broken identity; editors and writers use the strict reader. */
export function getIdentity(target: IdentityTarget, userId = currentUserId()): string {
	try {
		return readIdentity(target, userId)?.content ?? ""
	} catch (error) {
		console.warn(
			"Identity unavailable; conversation continues:",
			error instanceof Error ? error.message : String(error),
		)
		return ""
	}
}

export function saveIdentity(
	target: IdentityTarget,
	content: string,
	expectedVersion: number,
	userId = currentUserId(),
	force = false,
): IdentityVersion {
	userId = identityOwner(target, userId)
	const directory = identityDirectory(target, userId)
	const nextVersion = nextIdentityVersion(target, userId)
	const current = readIdentity(target, userId)
	if (!force && current?.content === content) return current
	if (expectedVersion !== (current?.version ?? 0)) throw new IdentityConflictError()
	const revision = { version: nextVersion, updatedAt: Date.now(), content }
	try {
		writeIdentityRevision(directory, revision)
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new IdentityConflictError()
		throw error
	}
	publishSyncAvailable(requireUserId(userId), "identity")
	return revision
}

/** Initialize only missing SOUL history; deliberate empty or damaged revisions are never replaced. */
export function seedSoul(userId = currentUserId()): void {
	if (revisionNumbers(identityDirectory("soul", userId)).length) return
	try {
		saveIdentity("soul", readFileSync(join(appRoot(), "data", "soul-seed.md"), "utf8"), 0, userId)
	} catch (error) {
		if (!(error instanceof IdentityConflictError)) throw error
		// Another writer initialized this profile first.
	}
}

export function restoreIdentity(
	target: IdentityTarget,
	version: number,
	expectedVersion: number,
	userId = currentUserId(),
): IdentityVersion {
	const revision = readIdentityRevision(identityDirectory(target, userId), version)
	return saveIdentity(target, revision.content, expectedVersion, userId, true)
}

export function loadIdentity(userId = currentUserId()): Identity {
	return { soul: getIdentity("soul", userId), user: getIdentity("user", userId) }
}

export function identitySnapshot(userId = currentUserId()): Identity & {
	versions: Record<IdentityTarget, number>
	nextVersions: Record<IdentityTarget, number>
} {
	const soul = readIdentity("soul", userId),
		user = readIdentity("user", userId)
	return {
		soul: soul?.content ?? "",
		user: user?.content ?? "",
		versions: { soul: soul?.version ?? 0, user: user?.version ?? 0 },
		nextVersions: { soul: nextIdentityVersion("soul", userId), user: nextIdentityVersion("user", userId) },
	}
}

/** The identity files are managed revisions; model file tools must use MAGI for edits. */
export function assertIdentityFileAccess(path: string, write = false): void {
	const check = (candidate: string) => {
		const owner = relative(USERS_DIR, candidate).split(/[\\/]/)
		if (owner[1] !== "identity" || owner[0] === "..") return
		if (write) throw new Error("Use propose_identity_edit to change identity; saved revisions are immutable")
		if (owner[0] !== currentUserId() && !(owner[2] === "soul" && owner[0] === identityOwner("soul")))
			throw new Error("Identity belongs to another profile")
	}
	const requested = resolve(path)
	check(requested)
	// lstat also detects dangling file links: realpath rejects those rather than letting a write follow them.
	const canonical = lstatSync(requested, { throwIfNoEntry: false })
		? realpathSync(requested)
		: join(realpathSync(dirname(requested)), basename(requested))
	check(canonical)
}
