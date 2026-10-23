import { createHash } from "node:crypto"
import {
	constants,
	existsSync,
	closeSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
} from "node:fs"
import { join } from "node:path"
import { composeSoul, validateSoulDefinition, type IdentityVersion, type SoulDefinition } from "@clara/shared"
import { assertRealDirectory, writeAtomicFile } from "../files/atomic.ts"

const digest = (text: string) => createHash("sha256").update(text).digest("hex")
export const soulRevisionPath = (directory: string, version: number) =>
	join(directory, String(version).padStart(6, "0"))

function readRegularFile(path: string): string {
	const stat = lstatSync(path)
	if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("SOUL modules and manifests must be regular files")
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
	try {
		return readFileSync(fd, "utf8")
	} finally {
		closeSync(fd)
	}
}

export function readSoulRevision(directory: string, version: number): IdentityVersion {
	const folder = soulRevisionPath(directory, version)
	assertRealDirectory(folder)
	const manifest = JSON.parse(readRegularFile(join(folder, "manifest.json"))) as {
		version: number
		updatedAt: number
		modules: Record<string, { sha256: string }>
		compositions: SoulDefinition["compositions"]
	}
	if (manifest.version !== version || !Number.isSafeInteger(manifest.updatedAt) || manifest.updatedAt < 0)
		throw new Error("SOUL revision metadata is damaged")
	// Validate filenames before resolving any module path supplied by the manifest.
	const definition = validateSoulDefinition({
		modules: Object.fromEntries(Object.keys(manifest.modules ?? {}).map((name) => [name, ""])),
		compositions: manifest.compositions,
	})
	for (const name of Object.keys(definition.modules)) {
		const text = readRegularFile(join(folder, name))
		if (digest(text) !== manifest.modules[name]?.sha256)
			throw new Error(`SOUL module ${name} is incomplete or damaged`)
		definition.modules[name] = text
	}
	return { version, updatedAt: manifest.updatedAt, content: composeSoul(definition), soulDefinition: definition }
}

/** Publish all modules and their manifest together; another writer can win, never be overwritten. */
export function writeSoulRevision(
	directory: string,
	revision: IdentityVersion,
	value: SoulDefinition,
): IdentityVersion {
	const definition = validateSoulDefinition(value)
	if (
		!Number.isSafeInteger(revision.version) ||
		revision.version < 1 ||
		!Number.isSafeInteger(revision.updatedAt) ||
		revision.updatedAt < 0
	)
		throw new Error("Invalid SOUL revision")
	assertRealDirectory(directory)
	mkdirSync(directory, { recursive: true, mode: 0o700 })
	if (
		existsSync(soulRevisionPath(directory, revision.version)) ||
		existsSync(`${soulRevisionPath(directory, revision.version)}.md`)
	)
		throw Object.assign(new Error("Identity revision already exists"), { code: "EEXIST" })
	const temporary = mkdtempSync(join(directory, ".soul-"))
	try {
		for (const [name, content] of Object.entries(definition.modules))
			writeAtomicFile(join(temporary, name), content, true)
		writeAtomicFile(
			join(temporary, "manifest.json"),
			JSON.stringify(
				{
					version: revision.version,
					updatedAt: revision.updatedAt,
					modules: Object.fromEntries(
						Object.entries(definition.modules).map(([name, content]) => [
							name,
							{ sha256: digest(content) },
						]),
					),
					compositions: definition.compositions,
				},
				null,
				2,
			) + "\n",
			true,
		)
		renameSync(temporary, soulRevisionPath(directory, revision.version))
		const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY)
		try {
			fsyncSync(fd)
		} finally {
			closeSync(fd)
		}
	} finally {
		rmSync(temporary, { recursive: true, force: true })
	}
	return {
		version: revision.version,
		updatedAt: revision.updatedAt,
		content: composeSoul(definition),
		soulDefinition: definition,
	}
}
