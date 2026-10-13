import {
	cpSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	unlinkSync,
} from "node:fs"
import { randomUUID } from "node:crypto"
import { basename, extname, join, resolve, sep } from "node:path"
import { TASKS_DIR } from "../core/paths"
import { appRoot } from "../core/app-root"
import { writeFileAtomic } from "./markdown"
import { folderToTaskDefinition, taskDirHasOrchestrator } from "./loader"
import type { DefinitionStoreOptions } from "./definitions"
import type { TaskDefinition, TaskFileContent, TaskFileInfo, TaskMetaPatch, TaskSchedulePolicy } from "$lib/types/task"

const CORE_TASK_DIR = join(appRoot(), "data", "tasks")
const USER_TASK_DIR = TASKS_DIR

/** Files that define the task itself and may never be renamed or deleted. */
const PROTECTED_FILES = new Set(["task.js", "task.json"])

/**
 * Whether a name targets a protected file. Compared case-insensitively because a
 * case-insensitive filesystem (e.g. macOS) maps "task.JS" onto "task.js" — without
 * this, deleting "task.JS" would remove the real orchestrator.
 */
function isProtectedFile(name: string): boolean {
	return PROTECTED_FILES.has(name.toLowerCase())
}

/** Step-file extensions a user may create/edit. task.js/task.json are allowed via PROTECTED_FILES. */
const EDITABLE_EXTENSIONS = new Set([".sh", ".md", ".py", ".mjs", ".js", ".json", ".txt"])

const SAFE_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/

const LANGUAGE_BY_EXT: Record<string, string> = {
	".sh": "shell",
	".md": "markdown",
	".py": "python",
	".js": "javascript",
	".mjs": "javascript",
	".json": "json",
	".txt": "plaintext",
}

function coreTaskDir(options: DefinitionStoreOptions): string {
	return options.coreTaskDir ?? CORE_TASK_DIR
}

function userTaskDir(options: DefinitionStoreOptions): string {
	return options.userTaskDir ?? USER_TASK_DIR
}

function languageFor(name: string): string {
	return LANGUAGE_BY_EXT[extname(name).toLowerCase()] ?? "plaintext"
}

/**
 * Validate a step filename: a bare basename, safe charset, and an allowed
 * extension (unless it is task.js/task.json). Rejects traversal and separators.
 */
function assertSafeStepFilename(name: string): void {
	if (!name || name !== basename(name)) throw new Error(`Invalid filename "${name}"`)
	if (name === "." || name === "..") throw new Error(`Invalid filename "${name}"`)
	if (name.includes("/") || name.includes("\\") || name.includes("\0")) throw new Error(`Invalid filename "${name}"`)
	if (!SAFE_FILENAME_RE.test(name)) throw new Error(`Invalid filename "${name}"`)
	if (isProtectedFile(name)) return
	const ext = extname(name).toLowerCase()
	if (!EDITABLE_EXTENSIONS.has(ext)) throw new Error(`Unsupported file type "${ext || name}"`)
}

/** Defense in depth: ensure join(dir, name) cannot escape dir, then return it. */
function safeJoin(dir: string, name: string): string {
	const full = resolve(dir, name)
	const root = resolve(dir)
	if (full !== join(root, name) || !full.startsWith(root + sep)) {
		throw new Error(`Invalid filename "${name}"`)
	}
	return full
}

interface ResolvedFolder {
	dir: string
	source: "user" | "core"
}

/** Resolve the effective task folder: the user override if present, else core. */
function resolveTaskFolder(id: string, options: DefinitionStoreOptions): ResolvedFolder | null {
	const userDir = join(userTaskDir(options), id)
	if (taskDirHasOrchestrator(userDir)) return { dir: userDir, source: "user" }
	const coreDir = join(coreTaskDir(options), id)
	if (taskDirHasOrchestrator(coreDir)) return { dir: coreDir, source: "core" }
	return null
}

/** True when the id refers to a folder-based (orchestrator) task in user or core. */
export function isFolderTask(id: string, options: DefinitionStoreOptions = {}): boolean {
	return resolveTaskFolder(id, options) !== null
}

/**
 * Copy-on-write primitive. Returns the user folder for a task, creating it on
 * first edit by copying the whole core folder (all step files) so the override
 * is self-contained and runnable. Idempotent: an existing user folder is left
 * untouched. Never writes to the core folder.
 */
export function ensureUserFolderCopy(id: string, options: DefinitionStoreOptions = {}): string {
	const userDir = join(userTaskDir(options), id)
	if (existsSync(userDir)) return userDir
	const coreDir = join(coreTaskDir(options), id)
	mkdirSync(userTaskDir(options), { recursive: true })
	if (taskDirHasOrchestrator(coreDir)) {
		// Copy into a sibling temp dir, then atomically rename into place. A crash
		// mid-copy leaves only the temp dir (cleaned below) — never a half-populated
		// override that would break the task at runtime.
		const tmpDir = `${userDir}.tmp-${process.pid}-${randomUUID()}`
		try {
			cpSync(coreDir, tmpDir, { recursive: true })
			renameSync(tmpDir, userDir)
		} catch (err) {
			rmSync(tmpDir, { recursive: true, force: true })
			// Lost a race: another writer materialized the override first — use it.
			if (existsSync(userDir)) return userDir
			throw err
		}
		return userDir
	}
	mkdirSync(userDir, { recursive: true })
	return userDir
}

/** List the editable files in a folder task (effective folder, user-else-core). */
export function listFolderTaskFiles(id: string, options: DefinitionStoreOptions = {}): TaskFileInfo[] {
	const folder = resolveTaskFolder(id, options)
	if (!folder) throw new Error(`Task "${id}" is not a folder-based task`)
	const files: TaskFileInfo[] = []
	for (const entry of readdirSync(folder.dir, { withFileTypes: true })) {
		if (!entry.isFile()) continue
		const name = entry.name
		const isProtected = isProtectedFile(name)
		if (!isProtected && !EDITABLE_EXTENSIONS.has(extname(name).toLowerCase())) continue
		let size = 0
		try {
			size = statSync(join(folder.dir, name)).size
		} catch {
			// File vanished between readdir and stat — skip its size.
		}
		files.push({ name, language: languageFor(name), protected: isProtected, source: folder.source, size })
	}
	return files.sort(byProtectedThenName)
}

function byProtectedThenName(a: TaskFileInfo, b: TaskFileInfo): number {
	const rank = (f: TaskFileInfo) => (f.name === "task.json" ? 0 : f.name === "task.js" ? 1 : 2)
	return rank(a) - rank(b) || a.name.localeCompare(b.name)
}

/** Read a single folder-task file (user override if present, else core). */
export function readFolderTaskFile(id: string, name: string, options: DefinitionStoreOptions = {}): TaskFileContent {
	assertSafeStepFilename(name)
	const userDir = join(userTaskDir(options), id)
	const userFile = safeJoin(userDir, name)
	if (existsSync(userFile)) {
		return { name, content: readFileSync(userFile, "utf8"), language: languageFor(name), source: "user" }
	}
	const coreDir = join(coreTaskDir(options), id)
	const coreFile = safeJoin(coreDir, name)
	if (existsSync(coreFile)) {
		return { name, content: readFileSync(coreFile, "utf8"), language: languageFor(name), source: "core" }
	}
	throw new Error(`File "${name}" not found in task "${id}"`)
}

function fileInfoFor(dir: string, name: string): TaskFileInfo {
	let size = 0
	try {
		size = statSync(join(dir, name)).size
	} catch {
		// ignore — caller just wrote it
	}
	return { name, language: languageFor(name), protected: isProtectedFile(name), source: "user", size }
}

/** Write (overwrite) a folder-task file, copying the core folder on first edit. */
export function writeFolderTaskFile(
	id: string,
	name: string,
	content: string,
	options: DefinitionStoreOptions = {},
): TaskFileInfo {
	assertSafeStepFilename(name)
	if (name.toLowerCase() === "task.json") assertValidJson(content)
	const userDir = ensureUserFolderCopy(id, options)
	writeFileAtomic(safeJoin(userDir, name), content)
	return fileInfoFor(userDir, name)
}

/** Create a new step file, rejecting a name that already exists in the effective folder. */
export function createFolderTaskFile(
	id: string,
	name: string,
	content = "",
	options: DefinitionStoreOptions = {},
): TaskFileInfo {
	assertSafeStepFilename(name)
	if (isProtectedFile(name)) throw new Error(`"${name}" already exists`)
	const folder = resolveTaskFolder(id, options)
	if (folder && existsSync(join(folder.dir, name))) throw new Error(`"${name}" already exists`)
	return writeFolderTaskFile(id, name, content, options)
}

/** Delete a step file (copy-on-write first). task.js/task.json cannot be deleted. */
export function deleteFolderTaskFile(id: string, name: string, options: DefinitionStoreOptions = {}): void {
	assertSafeStepFilename(name)
	if (isProtectedFile(name)) throw new Error(`"${name}" cannot be deleted`)
	const folder = resolveTaskFolder(id, options)
	if (!folder || !existsSync(join(folder.dir, name))) {
		throw new Error(`File "${name}" not found in task "${id}"`)
	}
	const userDir = ensureUserFolderCopy(id, options)
	const file = safeJoin(userDir, name)
	if (existsSync(file)) unlinkSync(file)
}

function assertValidJson(content: string): void {
	try {
		JSON.parse(content)
	} catch (err: unknown) {
		throw new Error(`task.json contains invalid JSON: ${err instanceof Error ? err.message : String(err)}`, {
			cause: err,
		})
	}
}

/** Read the effective task.json as a raw object (preserving unknown keys). */
export function readFolderTaskMeta(id: string, options: DefinitionStoreOptions = {}): Record<string, unknown> {
	const folder = resolveTaskFolder(id, options)
	if (!folder) throw new Error(`Task "${id}" is not a folder-based task`)
	const jsonPath = join(folder.dir, "task.json")
	if (!existsSync(jsonPath)) return {}
	let parsed: unknown
	try {
		parsed = JSON.parse(readFileSync(jsonPath, "utf8"))
	} catch (err: unknown) {
		throw new Error(
			`task.json is not valid JSON (${err instanceof Error ? err.message : String(err)}). Fix it in the Files tab before editing metadata.`,
			{ cause: err },
		)
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		throw new Error("task.json must contain a JSON object. Fix it in the Files tab before editing metadata.")
	}
	return parsed as Record<string, unknown>
}

/**
 * Merge a metadata patch into task.json. Only provided fields change; a `null`
 * value deletes the key. Unknown keys (e.g. statePath) are preserved. Copies the
 * core folder on first edit and returns the refreshed TaskDefinition.
 */
export function updateFolderTaskMeta(
	id: string,
	patch: TaskMetaPatch,
	options: DefinitionStoreOptions = {},
): TaskDefinition {
	const meta = readFolderTaskMeta(id, options)
	applyMetaPatch(meta, patch)
	const userDir = ensureUserFolderCopy(id, options)
	writeFileAtomic(join(userDir, "task.json"), `${JSON.stringify(meta, null, 2)}\n`)
	return folderToTaskDefinition(userDir, id)
}

function applyMetaPatch(meta: Record<string, unknown>, patch: TaskMetaPatch): void {
	const setOrDelete = (key: string, value: unknown) => {
		if (value === null || value === undefined) delete meta[key]
		else meta[key] = value
	}

	if ("name" in patch) {
		const name = typeof patch.name === "string" ? patch.name.trim() : ""
		if (!name) throw new Error("name must be a non-empty string")
		meta.name = name
	}
	if ("description" in patch) setOrDelete("description", normalizeOptionalString(patch.description))
	if ("cwd" in patch) setOrDelete("cwd", normalizeOptionalString(patch.cwd))
	if ("statePath" in patch) setOrDelete("statePath", normalizeOptionalString(patch.statePath))
	if ("enabled" in patch) {
		if (typeof patch.enabled !== "boolean") throw new Error("enabled must be a boolean")
		meta.enabled = patch.enabled
	}
	if ("schedule" in patch) {
		const schedule = normalizeOptionalString(patch.schedule)
		if (schedule === undefined) delete meta.schedule
		else meta.schedule = schedule
	}
	if ("tags" in patch) {
		if (patch.tags === null || patch.tags === undefined) delete meta.tags
		else {
			if (!Array.isArray(patch.tags) || patch.tags.some((t: unknown) => typeof t !== "string")) {
				throw new Error("tags must be an array of strings")
			}
			meta.tags = patch.tags
		}
	}
	if ("timeout" in patch) setOrDelete("timeout", normalizeNonNegativeNumber(patch.timeout, "timeout"))
	if ("schedulePolicy" in patch) {
		const policy = normalizeSchedulePolicy(patch.schedulePolicy)
		if (policy === undefined) delete meta.schedulePolicy
		else meta.schedulePolicy = policy
	}
}

function normalizeOptionalString(value: string | null | undefined): string | undefined {
	if (value === null || value === undefined) return undefined
	const trimmed = String(value).trim()
	return trimmed ? trimmed : undefined
}

function normalizeNonNegativeNumber(value: number | null | undefined, field: string): number | undefined {
	if (value === null || value === undefined) return undefined
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
		throw new Error(`${field} must be a non-negative number`)
	}
	return Math.floor(value)
}

function normalizeSchedulePolicy(value: TaskSchedulePolicy | null | undefined): TaskSchedulePolicy | undefined {
	if (!value || typeof value !== "object") return undefined
	const policy: TaskSchedulePolicy = {}
	if (value.staleAfterSeconds !== undefined) {
		const stale = normalizeNonNegativeNumber(value.staleAfterSeconds, "staleAfterSeconds")
		if (stale !== undefined) policy.staleAfterSeconds = stale
	}
	if (value.runWhen === "idle" || value.runWhen === "immediate") policy.runWhen = value.runWhen
	if (typeof value.priority === "number" && Number.isFinite(value.priority))
		policy.priority = Math.trunc(value.priority)
	return Object.keys(policy).length > 0 ? policy : undefined
}
