import { createHash } from "node:crypto"
import { constants, closeSync, existsSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync } from "node:fs"
import { basename, dirname, join, relative, resolve } from "node:path"
import {
	composeSoul,
	isInnerProfile,
	isSubconsciousModule,
	SOUL_MODULE_NAME,
	type ToolPermissionProfileId,
	isolateSoulDefinition,
	coreSoul,
	isCoreOnlySoul,
	SOUL_CORE,
	SOUL_SUBCONSCIOUS_CORE,
	SoulValidationError,
	type SoulDefinition,
	type SoulMode,
	type Identity,
	type IdentityTarget,
	type IdentityVersion,
} from "@clara/shared"
import { CLARA_SCOPE_ID, USERS_DIR } from "./paths.ts"
import { currentUserId, DEFAULT_USER_ID, requireUserId } from "./users.ts"
import { appRoot } from "./app-root.ts"
import { assertRealDirectory, writeAtomicFile } from "../files/atomic.ts"
import { publishSyncAvailable } from "../sync/change-signal.ts"
import { readSoulRevision, soulRevisionPath, writeSoulRevision } from "./soul-files.ts"

export type { Identity, IdentityTarget, IdentityVersion }

/** Both voices share one revision store, with independent module namespaces and no shared USER. */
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
		.filter((name) => /^\d{6,}(?:\.md)?$/.test(name))
		.map((name) => Number(name.replace(/\.md$/, "")))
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
	if (existsSync(soulRevisionPath(directory, version))) return readSoulRevision(directory, version)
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
	if (existsSync(soulRevisionPath(directory, revision.version)))
		throw Object.assign(new Error("Identity revision already exists"), { code: "EEXIST" })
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
	const inner = target === "soul" && userId === CLARA_SCOPE_ID
	userId = identityOwner(target, userId)
	const directory = identityDirectory(target, userId)
	const nextVersion = nextIdentityVersion(target, userId)
	const current = readIdentity(target, userId)
	if (!force && !inner && current?.content === content) return current
	if (expectedVersion !== (current?.version ?? 0)) throw new IdentityConflictError()
	if (target === "soul") {
		if (current?.soulDefinition && !isCoreOnlySoul(current.soulDefinition))
			throw new SoulValidationError(
				"This SOUL has multiple modules or context-specific compositions. Whole-document replacement is unavailable; edit its modules together instead. Use read_identity and propose_identity_edit; read soul-modules.md.",
			)
		const definition = isolateSoulDefinition(current?.soulDefinition ?? coreSoul(content))
		definition.modules[inner ? SOUL_SUBCONSCIOUS_CORE : SOUL_CORE] = content
		return saveSoulDefinition(definition, expectedVersion, userId, force)
	}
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
		saveSoulDefinition(coreSoul(readFileSync(join(appRoot(), "data", "soul-seed.md"), "utf8")), 0, userId)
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
	if (target === "soul")
		return saveSoulDefinition(revision.soulDefinition ?? coreSoul(revision.content), expectedVersion, userId, true)
	return saveIdentity(target, revision.content, expectedVersion, userId, true)
}

export function loadIdentity(userId = currentUserId(), mode: SoulMode = "chat"): Identity {
	let soul: string
	try {
		const revision = readIdentity("soul", userId)
		soul = revision?.soulDefinition ? composeSoul(revision.soulDefinition, mode) : (revision?.content ?? "")
	} catch (error) {
		console.warn(
			"SOUL unavailable; conversation continues:",
			error instanceof Error ? error.message : String(error),
		)
		soul = ""
	}
	return { soul, user: getIdentity("user", userId) }
}

export function saveSoulDefinition(
	value: SoulDefinition,
	expectedVersion: number,
	userId = currentUserId(),
	force = false,
): IdentityVersion {
	const definition = isolateSoulDefinition(value)
	userId = identityOwner("soul", userId)
	const nextVersion = nextIdentityVersion("soul", userId)
	const current = readIdentity("soul", userId)
	if (!force && current?.soulDefinition && JSON.stringify(current.soulDefinition) === JSON.stringify(definition))
		return current
	if (expectedVersion !== (current?.version ?? 0)) throw new IdentityConflictError()
	let revision: IdentityVersion
	try {
		revision = writeSoulRevision(
			identityDirectory("soul", userId),
			{ version: nextVersion, updatedAt: Date.now(), content: "" },
			definition,
		)
	} catch (error) {
		if (["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? ""))
			throw new IdentityConflictError()
		throw error
	}
	publishSyncAvailable(requireUserId(userId), "identity")
	return revision
}

/** Publish independent voice copies, preserving every byte, order and historical revision. */
export function migrateSoulModules(
	userId = currentUserId(),
	subconsciousModules: Record<string, string> = {},
): {
	status: "missing" | "already-modular" | "migrated"
	version?: number
} {
	const current = readIdentity("soul", userId)
	if (!current) return { status: "missing" }
	const before = current.soulDefinition ?? coreSoul(current.content)
	const definition = isolateSoulDefinition(before)
	for (const [name, content] of Object.entries(subconsciousModules)) {
		if (!isSubconsciousModule(name) || typeof content !== "string")
			throw new SoulValidationError("Imported files must be SOUL-NAME-SUBCONSCIOUS.md Markdown modules")
		definition.modules[name] = content
	}
	if (current.soulDefinition && JSON.stringify(definition) === JSON.stringify(current.soulDefinition))
		return { status: "already-modular", version: current.version }
	if (composeSoul(before, "chat") !== composeSoul(definition, "chat"))
		throw new Error("SOUL migration would change foreground text")
	for (const mode of ["subconscious", "autonomy"] as const) {
		const expected = definition.compositions[mode]
			.map((name, index) => subconsciousModules[name] ?? before.modules[before.compositions[mode][index]])
			.join("\n\n")
		if (expected !== composeSoul(definition, mode))
			throw new Error(`SOUL migration would unexpectedly change ${mode}`)
	}
	const saved = saveSoulDefinition(definition, current.version, userId)
	const verified = readIdentityRevision(identityDirectory("soul", userId), saved.version).soulDefinition!
	for (const mode of ["chat", "subconscious", "autonomy"] as const)
		if (composeSoul(definition, mode) !== composeSoul(verified, mode))
			throw new Error(`SOUL migration did not preserve intended ${mode} text`)
	for (const [name, content] of Object.entries(before.modules))
		if (verified.modules[name] !== (subconsciousModules[name] ?? content))
			throw new Error(`SOUL migration changed ${name}`)
	for (const [name, content] of Object.entries(subconsciousModules))
		if (verified.modules[name] !== content) throw new Error(`SOUL migration changed imported ${name}`)
	return { status: "migrated", version: saved.version }
}

export function identitySnapshot(userId = currentUserId()): Identity & {
	versions: Record<IdentityTarget, number>
	nextVersions: Record<IdentityTarget, number>
} {
	const soul = readIdentity("soul", userId),
		user = readIdentity("user", userId)
	return {
		soul: soul?.content ?? "",
		soulDefinition: isolateSoulDefinition(soul?.soulDefinition ?? coreSoul(soul?.content ?? "")),
		user: user?.content ?? "",
		versions: { soul: soul?.version ?? 0, user: user?.version ?? 0 },
		nextVersions: { soul: nextIdentityVersion("soul", userId), user: nextIdentityVersion("user", userId) },
	}
}

/** The identity files are managed revisions; model file tools must use MAGI for edits. */
export function assertIdentityFileAccess(path: string, write = false, profile?: ToolPermissionProfileId): void {
	const check = (candidate: string) => {
		const owner = relative(USERS_DIR, candidate).split(/[\\/]/)
		if (owner[1] !== "identity" || owner[0] === "..") return
		if (write) throw new Error("Use propose_identity_edit to change identity; saved revisions are immutable")
		if (owner[0] !== currentUserId() && !(owner[2] === "soul" && owner[0] === identityOwner("soul")))
			throw new Error("Identity belongs to another profile")
		if (owner[2] === "soul") {
			const name = owner.at(-1)!
			const inner = isInnerProfile(profile) || currentUserId() === CLARA_SCOPE_ID
			if (!SOUL_MODULE_NAME.test(name) || isSubconsciousModule(name) !== inner)
				throw new Error("Use read_identity to read your own voice's SOUL modules and ordering")
		}
	}
	const requested = resolve(path)
	check(requested)
	// lstat also detects dangling file links: realpath rejects those rather than letting a write follow them.
	const canonical = lstatSync(requested, { throwIfNoEntry: false })
		? realpathSync(requested)
		: join(realpathSync(dirname(requested)), basename(requested))
	check(canonical)
}
