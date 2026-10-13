import { migrateLegacyPlaybooks } from "./migration"
import { join } from "node:path"
import { rmSync, existsSync, readdirSync } from "node:fs"
import { PLAYBOOKS_DIR } from "../core/paths"
import { appRoot } from "../core/app-root"
import {
	deletePlaybookMarkdownFile,
	playbookMarkdownPath,
	playbookMarkdownFileExists,
	playbookMarkdownToDefinition,
	playbookToMarkdown,
	readPlaybookMarkdownDirSafe,
	readPlaybookMarkdownSource,
	writePlaybookMarkdownFile,
	writePlaybookMarkdownSource,
} from "./markdown"
import { lintPlaybookDefinition, validatePlaybookDefinition } from "./validation"
import { playbookDirHasOrchestrator, readOrchestratorSource, folderToPlaybookDefinition } from "./loader"
import { ensureUserFolderCopy } from "./folder-files"
import { writeFileAtomic } from "./markdown"
import type { DefinitionLintResult, PlaybookDefinition, PlaybookDefinitionEntry } from "$lib/types/playbook"

const CORE_PLAYBOOK_DIR = join(appRoot(), "data", "playbooks")
const USER_PLAYBOOK_DIR = PLAYBOOKS_DIR

export interface DefinitionStoreOptions {
	corePlaybookDir?: string
	userPlaybookDir?: string
}

interface NamedDefinition {
	id: string
	name: string
}

function toDefinitionId(name: string, fallback: string): string {
	return (
		name
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "") || fallback
	)
}

function uniqueDefinitionId(name: string, existingIds: Iterable<string>, fallback: string): string {
	const taken = new Set(existingIds)
	const base = toDefinitionId(name, fallback)
	if (!taken.has(base)) return base
	for (let i = 2; ; i++) {
		const candidate = `${base}-${i}`
		if (!taken.has(candidate)) return candidate
	}
}

export function createDefaultPlaybookDefinition(name: string, existingIds: Iterable<string>): PlaybookDefinition {
	const id = uniqueDefinitionId(name, existingIds, "playbook")
	return validatePlaybookDefinition({
		id,
		name,
		enabled: false,
		schedule: null,
		cwd: "@/playbooks/artifacts/{{playbook-id}}",
		steps: [],
	})
}

function corePlaybookDir(options: DefinitionStoreOptions): string {
	return options.corePlaybookDir ?? CORE_PLAYBOOK_DIR
}

function userPlaybookDir(options: DefinitionStoreOptions): string {
	const dir = options.userPlaybookDir ?? USER_PLAYBOOK_DIR
	if (!options.userPlaybookDir) migrateLegacyPlaybooks(dir)
	return dir
}

function parseErrorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err)
}

function invalidPlaybookEntry(
	id: string,
	error: string,
	source: "core" | "user",
	playbookDir?: string,
): PlaybookDefinitionEntry {
	return {
		id,
		name: id,
		enabled: false,
		schedule: null,
		steps: [],
		invalid: true,
		error,
		source,
		// Carry playbookDir for folder playbooks so they still serialize as format:"folder"
		// (and so the path is stripped on the way out), even when parsing failed.
		...(playbookDir ? { playbookDir } : {}),
	}
}

function isValidPlaybookEntry(playbook: PlaybookDefinitionEntry): playbook is PlaybookDefinition {
	return !("invalid" in playbook && playbook.invalid)
}

function listPlaybookEntriesFromDir(dir: string, source: "core" | "user"): PlaybookDefinitionEntry[] {
	const mdEntries = readPlaybookMarkdownDirSafe(dir).map(
		(result) =>
			result.playbook ?? invalidPlaybookEntry(result.id, result.error ?? "Invalid playbook definition", source),
	)

	const folderEntries: PlaybookDefinitionEntry[] = []
	try {
		if (existsSync(dir)) {
			const entries = readdirSync(dir, { withFileTypes: true })
			for (const entry of entries) {
				if (!entry.isDirectory()) continue
				const playbookDir = join(dir, entry.name)
				if (!playbookDirHasOrchestrator(playbookDir)) continue
				try {
					const playbook = folderToPlaybookDefinition(playbookDir, entry.name)
					folderEntries.push(playbook)
				} catch (err: unknown) {
					folderEntries.push(
						invalidPlaybookEntry(
							entry.name,
							err instanceof Error ? err.message : String(err),
							source,
							playbookDir,
						),
					)
				}
			}
		}
	} catch {
		// Directory scan failed — fall back to markdown-only
	}

	return [...mdEntries, ...folderEntries]
}

function listCorePlaybookEntries(options: DefinitionStoreOptions = {}): PlaybookDefinitionEntry[] {
	return listPlaybookEntriesFromDir(corePlaybookDir(options), "core")
}

function listUserPlaybookEntries(options: DefinitionStoreOptions = {}): PlaybookDefinitionEntry[] {
	return listPlaybookEntriesFromDir(userPlaybookDir(options), "user")
}

function sortDefinitions<T extends NamedDefinition>(items: T[]): T[] {
	return [...items].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
}

function mergeDefinitions<T extends NamedDefinition>(core: T[], user: T[]): T[] {
	const byId = new Map<string, T>()
	for (const item of core) byId.set(item.id, item)
	for (const item of user) byId.set(item.id, item)
	return sortDefinitions([...byId.values()])
}

function isCorePlaybook(id: string, options: DefinitionStoreOptions = {}): boolean {
	try {
		if (playbookMarkdownFileExists(corePlaybookDir(options), id)) return true
		const playbookDir = join(corePlaybookDir(options), id)
		return playbookDirHasOrchestrator(playbookDir)
	} catch {
		return false
	}
}

export function listPlaybooks(options: DefinitionStoreOptions = {}): PlaybookDefinition[] {
	return listPlaybookEntries(options).filter(isValidPlaybookEntry)
}

export function listPlaybookEntries(options: DefinitionStoreOptions = {}): PlaybookDefinitionEntry[] {
	const core = listCorePlaybookEntries(options)
	const user = listUserPlaybookEntries(options)
	return mergeDefinitions(core, user)
}

export function getPlaybook(id: string, options: DefinitionStoreOptions = {}): PlaybookDefinition | null {
	const playbook = getPlaybookEntry(id, options)
	return playbook && isValidPlaybookEntry(playbook) ? playbook : null
}

export function getPlaybookEntry(id: string, options: DefinitionStoreOptions = {}): PlaybookDefinitionEntry | null {
	return listPlaybookEntries(options).find((playbook) => playbook.id === id) ?? null
}

export function getPlaybookByName(nameOrId: string, options: DefinitionStoreOptions = {}): PlaybookDefinition | null {
	const needle = nameOrId.trim().toLowerCase()
	if (!needle) return null
	return (
		listPlaybooks(options).find(
			(playbook) => playbook.id.toLowerCase() === needle || playbook.name.toLowerCase() === needle,
		) ?? null
	)
}

/**
 * Prepare a playbook for sending to the client: add the `format` discriminator
 * (derived from `playbookDir`) and strip `playbookDir` itself, which is an absolute
 * server path the frontend must not see. The frontend branches on `format`.
 */
export function serializePlaybook<T extends PlaybookDefinitionEntry>(playbook: T): T {
	const { playbookDir, ...rest } = playbook
	// `cwd` defaults to the absolute playbookDir when playbook.json omits it (loader.ts);
	// that's the same server-path leak we strip for playbookDir, so drop it too. An
	// explicit cwd (e.g. "@/playbooks/artifacts/{{playbook-id}}") is preserved.
	if (playbookDir && rest.cwd === playbookDir) delete rest.cwd
	return { ...rest, format: playbookDir ? "folder" : "markdown" } as T
}

export function savePlaybook(playbook: PlaybookDefinition, options: DefinitionStoreOptions = {}): PlaybookDefinition {
	const normalized = validatePlaybookDefinition(playbook)
	if (normalized.enabled) {
		const result = lintPlaybookDefinition(normalized)
		if (!result.ok) throw new Error(result.errors.join("; "))
	}
	return writePlaybookMarkdownFile(userPlaybookDir(options), normalized)
}

export function savePlaybookMarkdown(
	id: string,
	markdown: string,
	options: DefinitionStoreOptions = {},
): PlaybookDefinition {
	const normalized = playbookMarkdownToDefinition(markdown, playbookMarkdownPath(userPlaybookDir(options), id))
	if (normalized.enabled) {
		const result = lintPlaybookDefinition(normalized)
		if (!result.ok) throw new Error(result.errors.join("; "))
	}
	return writePlaybookMarkdownSource(userPlaybookDir(options), id, markdown)
}

export function saveOrchestrator(
	id: string,
	content: string,
	jsonContent?: string,
	options: DefinitionStoreOptions = {},
): PlaybookDefinition {
	if (jsonContent) {
		try {
			JSON.parse(jsonContent)
		} catch (err: unknown) {
			throw new Error(
				`playbook.json contains invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
				{
					cause: err,
				},
			)
		}
	}
	// Copy-on-write: on first edit of a core playbook this copies the WHOLE folder
	// (all step files) into the user dir, so the override stays self-contained and
	// runnable. Then write playbook.js (and playbook.json if supplied) atomically.
	const playbookFolder = ensureUserFolderCopy(id, options)
	writeFileAtomic(join(playbookFolder, "playbook.js"), content)
	if (jsonContent) {
		writeFileAtomic(join(playbookFolder, "playbook.json"), jsonContent)
	}
	return folderToPlaybookDefinition(playbookFolder, id)
}

export function getPlaybookMarkdown(id: string, options: DefinitionStoreOptions = {}): string | null {
	const userSource = readPlaybookMarkdownSource(userPlaybookDir(options), id)
	if (userSource !== null) return userSource
	const coreSource = readPlaybookMarkdownSource(corePlaybookDir(options), id)
	if (coreSource !== null) return coreSource

	// Check folder-based playbooks
	const userPlaybookFolder = join(userPlaybookDir(options), id)
	const corePlaybookFolder = join(corePlaybookDir(options), id)
	const userOrch = readOrchestratorSource(userPlaybookFolder)
	if (userOrch) return userOrch
	const coreOrch = readOrchestratorSource(corePlaybookFolder)
	if (coreOrch) return coreOrch

	const playbook = getPlaybook(id, options)
	return playbook ? playbookToMarkdown(playbook) : null
}

export function deletePlaybook(id: string, options: DefinitionStoreOptions = {}): boolean {
	const deleted = deletePlaybookMarkdownFile(userPlaybookDir(options), id)
	if (deleted) return true

	// Try deleting folder-based playbook
	const playbookFolder = join(userPlaybookDir(options), id)
	if (existsSync(playbookFolder) && playbookDirHasOrchestrator(playbookFolder)) {
		rmSync(playbookFolder, { recursive: true, force: true })
		return true
	}

	if (isCorePlaybook(id, options)) throw new Error(`Playbook "${id}" is core and cannot be deleted from the app`)
	return false
}

export function lintPlaybook(id: string, options: DefinitionStoreOptions = {}): DefinitionLintResult | null {
	const playbook = getPlaybookEntry(id, options)
	if (!playbook) return null
	if (!isValidPlaybookEntry(playbook)) return { ok: false, errors: [playbook.error], warnings: [] }
	return lintPlaybookDefinition(playbook)
}

export function playbookDefinitionExists(id: string, options: DefinitionStoreOptions = {}): boolean {
	if (getPlaybookEntry(id, options)) return true
	try {
		if (
			playbookMarkdownFileExists(userPlaybookDir(options), id) ||
			playbookMarkdownFileExists(corePlaybookDir(options), id)
		)
			return true
		const userDir = join(userPlaybookDir(options), id)
		const coreDir = join(corePlaybookDir(options), id)
		if (playbookDirHasOrchestrator(userDir)) return true
		if (playbookDirHasOrchestrator(coreDir)) return true
		return false
	} catch (err: unknown) {
		console.warn(`Could not check playbook definition "${id}":`, parseErrorMessage(err))
		return false
	}
}
