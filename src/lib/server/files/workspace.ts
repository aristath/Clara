import { createReadStream } from "node:fs"
import { createHash, randomUUID } from "node:crypto"
import { link, lstat, mkdir, open, readdir, realpath, rename, rm, stat, unlink, writeFile } from "node:fs/promises"
import { basename, dirname, extname, join, relative as pathRelative, resolve, sep } from "node:path"
import { errorCode } from "@clara/shared"
import { CLARA_DIR } from "../core/paths.ts"
import { currentUserId } from "../core/users.ts"

const TEXT_EXTENSIONS = new Set([
	".c",
	".conf",
	".cpp",
	".css",
	".csv",
	".env",
	".go",
	".html",
	".js",
	".json",
	".jsonl",
	".log",
	".md",
	".mjs",
	".py",
	".rs",
	".sh",
	".toml",
	".ts",
	".txt",
	".xml",
	".yaml",
	".yml",
])

const IMAGE_TYPES: Record<string, string> = {
	".avif": "image/avif",
	".gif": "image/gif",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".png": "image/png",
	".svg": "image/svg+xml",
	".webp": "image/webp",
}

const AUDIO_TYPES: Record<string, string> = {
	".aac": "audio/aac",
	".flac": "audio/flac",
	".m4a": "audio/mp4",
	".mp3": "audio/mpeg",
	".oga": "audio/ogg",
	".ogg": "audio/ogg",
	".opus": "audio/ogg",
	".wav": "audio/wav",
}

const VIDEO_TYPES: Record<string, string> = {
	".avi": "video/x-msvideo",
	".m4v": "video/x-m4v",
	".mkv": "video/x-matroska",
	".mov": "video/quicktime",
	".mp4": "video/mp4",
	".webm": "video/webm",
}

const DOCUMENT_TYPES: Record<string, string> = {
	".doc": "application/msword",
	".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	".epub": "application/epub+zip",
	".pdf": "application/pdf",
	".ppt": "application/vnd.ms-powerpoint",
	".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	".xls": "application/vnd.ms-excel",
	".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	".zip": "application/zip",
}

const PROTECTED_PATHS = [
	/^\.sessions\.sqlite(?:-.+)?$/,
	/^edge(?:\/|$)/,
	/^shared\/(?:service-auth|telegram|telegram-state|users)\.json$/,
]

export interface WorkspaceFileEntry {
	name: string
	path: string
	type: "file" | "dir"
	sizeBytes: number | null
	updatedAt: string | null
	extension: string
	textLike: boolean
	image: boolean
}

export interface WorkspaceFileContent {
	path: string
	name: string
	sizeBytes: number
	updatedAt: string
	extension: string
	mimeType: string
	textLike: boolean
	image: boolean
	content: string
	truncated: boolean
	readOnly: boolean
}

// The file workspace is a single shared root for the whole install (it used to be per-user;
// that was deliberately collapsed to one shared drawer). Profile paths inside it are owner-scoped.
export function workspaceFileRoot(): string {
	return CLARA_DIR
}

export async function listWorkspaceFiles(path = ""): Promise<{
	path: string
	parentPath: string | null
	entries: WorkspaceFileEntry[]
}> {
	const root = workspaceFileRoot()
	const target = await resolveWorkspacePath(path, { root, mustExist: true })
	const info = await stat(target.absolute)
	if (!info.isDirectory()) throw new Error("Path is not a directory")
	const entries = await readdir(target.absolute, { withFileTypes: true })
	const result: WorkspaceFileEntry[] = []
	for (const entry of entries.sort((a, b) => {
		if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
		return a.name.localeCompare(b.name)
	})) {
		if (!entry.isDirectory() && !entry.isFile()) continue
		const childRelative = joinRelative(target.relative, entry.name)
		if (isOtherUserPath(joinRelative(target.canonicalRelative, entry.name))) continue
		const childAbsolute = join(target.absolute, entry.name)
		const childStat = await stat(childAbsolute)
		const extension = entry.isFile() ? extname(entry.name).toLowerCase() : ""
		result.push({
			name: entry.name,
			path: childRelative,
			type: entry.isDirectory() ? "dir" : "file",
			sizeBytes: entry.isFile() ? childStat.size : null,
			updatedAt: childStat.mtime.toISOString(),
			extension,
			textLike: entry.isFile() && isTextLike(entry.name),
			image: entry.isFile() && isImage(entry.name),
		})
	}
	return {
		path: target.relative,
		parentPath: parentRelative(target.relative),
		entries: result,
	}
}

export async function readWorkspaceFile(path: string, opts: { maxBytes?: number } = {}): Promise<WorkspaceFileContent> {
	const target = await resolveWorkspacePath(path, { root: workspaceFileRoot(), mustExist: true })
	assertNotProtected(target.relative)
	const info = await stat(target.absolute)
	if (!info.isFile()) throw new Error("Path is not a file")
	const maxBytes = clamp(opts.maxBytes ?? 1_000_000, 1, 5_000_000)
	const handle = await open(target.absolute, "r")
	let prefix: Buffer
	try {
		prefix = Buffer.alloc(Math.min(info.size, maxBytes))
		const { bytesRead } = await handle.read(prefix, 0, prefix.byteLength, 0)
		if (bytesRead < prefix.byteLength) prefix = prefix.subarray(0, bytesRead)
	} finally {
		await handle.close()
	}
	const extension = extname(target.absolute).toLowerCase()
	const mimeType = mimeTypeFor(target.absolute)
	const textLike = isTextLike(target.absolute) && !prefix.includes(0)
	return {
		path: target.relative,
		name: basename(target.absolute),
		sizeBytes: info.size,
		updatedAt: info.mtime.toISOString(),
		extension,
		mimeType,
		textLike,
		image: isImage(target.absolute),
		content: textLike ? prefix.toString("utf-8") : "",
		truncated: info.size > maxBytes,
		readOnly:
			isProtectedWorkspacePath(target.relative, true) || isProtectedWorkspacePath(target.canonicalRelative, true),
	}
}

export async function writeWorkspaceTextFile(path: string, content: string): Promise<WorkspaceFileEntry> {
	const target = await resolveWorkspacePath(path, { root: workspaceFileRoot(), forWrite: true })
	assertNotProtected(target.relative)
	await mkdir(dirname(target.absolute), { recursive: true })
	await writeFile(target.absolute, content, "utf-8")
	return workspaceEntryFor(target.relative, target.absolute)
}

export async function createWorkspaceTextFile(path: string, content: string): Promise<WorkspaceFileEntry> {
	const target = await resolveWorkspacePath(path, { root: workspaceFileRoot(), forWrite: true })
	assertNotProtected(target.relative)
	await mkdir(dirname(target.absolute), { recursive: true })
	await writeFile(target.absolute, content, { encoding: "utf-8", flag: "wx" })
	return workspaceEntryFor(target.relative, target.absolute)
}

export async function writeWorkspaceBinaryFile(path: string, content: Buffer): Promise<WorkspaceFileEntry> {
	const target = await resolveWorkspacePath(path, { root: workspaceFileRoot(), forWrite: true })
	assertNotProtected(target.relative)
	await mkdir(dirname(target.absolute), { recursive: true })
	await writeFile(target.absolute, content)
	return workspaceEntryFor(target.relative, target.absolute)
}

export async function createWorkspaceBinaryFile(path: string, content: Buffer): Promise<WorkspaceFileEntry> {
	const target = await resolveWorkspacePath(path, { root: workspaceFileRoot(), forWrite: true })
	assertNotProtected(target.relative)
	await mkdir(dirname(target.absolute), { recursive: true })
	await writeFile(target.absolute, content, { flag: "wx" })
	return workspaceEntryFor(target.relative, target.absolute)
}

/** Atomically create a workspace file from a bounded stream without buffering it in memory. */
export async function createWorkspaceStreamFile(
	path: string,
	content: AsyncIterable<Buffer | Uint8Array>,
): Promise<WorkspaceFileEntry> {
	const target = await resolveWorkspacePath(path, { root: workspaceFileRoot(), forWrite: true })
	assertNotProtected(target.relative)
	await mkdir(dirname(target.absolute), { recursive: true })
	const temporary = join(dirname(target.absolute), `.${basename(target.absolute)}.upload-${randomUUID()}`)
	const handle = await open(temporary, "wx")
	try {
		for await (const chunk of content) {
			const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
			let offset = 0
			while (offset < buffer.byteLength) {
				const { bytesWritten } = await handle.write(buffer, offset, buffer.byteLength - offset)
				offset += bytesWritten
			}
		}
		await handle.sync()
		await handle.close()
		await link(temporary, target.absolute)
		return workspaceEntryFor(target.relative, target.absolute)
	} finally {
		await handle.close().catch(() => undefined)
		await unlink(temporary).catch(() => undefined)
	}
}

export async function createWorkspaceDirectory(path: string): Promise<WorkspaceFileEntry> {
	const target = await resolveWorkspacePath(path, { root: workspaceFileRoot(), forWrite: true })
	assertNotProtected(target.relative)
	await mkdir(target.absolute, { recursive: true })
	return workspaceEntryFor(target.relative, target.absolute)
}

export async function renameWorkspacePath(path: string, nextPath: string): Promise<WorkspaceFileEntry> {
	const root = workspaceFileRoot()
	const source = await resolveWorkspacePath(path, { root, mustExist: true, forWrite: true })
	const target = await resolveWorkspacePath(nextPath, { root, forWrite: true })
	if (!source.relative || !target.relative) throw new Error("Cannot rename the workspace root")
	assertNotProtected(source.relative)
	assertNotProtected(target.relative)
	try {
		await stat(target.absolute)
		throw new Error("Destination already exists")
	} catch (err: unknown) {
		if (errorCode(err) !== "ENOENT") throw err
	}
	await mkdir(dirname(target.absolute), { recursive: true })
	await rename(source.absolute, target.absolute)
	return workspaceEntryFor(target.relative, target.absolute)
}

export async function deleteWorkspacePath(path: string): Promise<{ path: string }> {
	const target = await resolveWorkspacePath(path, { root: workspaceFileRoot(), mustExist: true, forWrite: true })
	if (!target.relative) throw new Error("Cannot delete the workspace root")
	assertNotProtected(target.relative)
	await rm(target.absolute, { recursive: true, force: false })
	return { path: target.relative }
}

export async function openWorkspaceReadStream(path: string) {
	const target = await resolveWorkspacePath(path, { root: workspaceFileRoot(), mustExist: true })
	assertNotProtected(target.relative)
	const info = await stat(target.absolute)
	if (!info.isFile()) throw new Error("Path is not a file")
	return {
		stream: createReadStream(target.absolute),
		sizeBytes: info.size,
		mimeType: mimeTypeFor(target.absolute),
		filename: basename(target.absolute),
	}
}

/** Validated internal path and metadata for server-side media processors. */
export async function inspectWorkspaceFile(path: string) {
	const target = await resolveWorkspacePath(path, { root: workspaceFileRoot(), mustExist: true })
	assertNotProtected(target.relative)
	const info = await stat(target.absolute)
	if (!info.isFile()) throw new Error("Path is not a file")
	return {
		path: target.relative,
		absolutePath: target.absolute,
		filename: basename(target.absolute),
		sizeBytes: info.size,
		mimeType: mimeTypeFor(target.absolute),
	}
}

/** Atomically publish a verified staging file without buffering it in memory. */
export async function publishWorkspaceStagedFile(
	path: string,
	stagedPath: string,
	opts: { overwrite: boolean; sha256: string },
): Promise<WorkspaceFileEntry> {
	const target = await resolveWorkspacePath(path, { root: workspaceFileRoot(), forWrite: true })
	if (!target.relative) throw new Error("A file path is required")
	assertNotProtected(target.relative)
	await mkdir(dirname(target.absolute), { recursive: true })
	const existing = await stat(target.absolute).catch((err: unknown) => {
		if (errorCode(err) === "ENOENT") return null
		throw err
	})
	if (existing && !existing.isFile()) throw new Error("Destination is not a file")
	if (existing && !opts.overwrite) {
		if (await fileHasSha256(target.absolute, opts.sha256))
			return workspaceEntryFor(target.relative, target.absolute)
		throw new Error("Destination already exists")
	}
	if (!existing) {
		await link(stagedPath, target.absolute)
		return workspaceEntryFor(target.relative, target.absolute)
	}
	const temporary = join(dirname(target.absolute), `.${basename(target.absolute)}.upload-${randomUUID()}`)
	try {
		await link(stagedPath, temporary)
		await rename(temporary, target.absolute)
	} finally {
		await unlink(temporary).catch(() => undefined)
	}
	return workspaceEntryFor(target.relative, target.absolute)
}

async function fileHasSha256(path: string, expected: string): Promise<boolean> {
	const hash = createHash("sha256")
	for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
	return hash.digest("hex") === expected
}

export function mimeTypeFor(path: string): string {
	const extension = extname(path).toLowerCase()
	if (IMAGE_TYPES[extension]) return IMAGE_TYPES[extension]
	if (AUDIO_TYPES[extension]) return AUDIO_TYPES[extension]
	if (VIDEO_TYPES[extension]) return VIDEO_TYPES[extension]
	if (DOCUMENT_TYPES[extension]) return DOCUMENT_TYPES[extension]
	if (isTextLike(path)) return "text/plain; charset=utf-8"
	return "application/octet-stream"
}

export function cleanWorkspaceRelativePath(path: string): string {
	const rel = String(path ?? "")
		.trim()
		.replace(/\\/g, "/")
		.replace(/^@\/?/, "")
	if (!rel) return ""
	if (rel.startsWith("/") || /^[a-z]:/i.test(rel)) throw new Error("Path must stay inside @/")
	const parts = rel.split("/").filter(Boolean)
	if (parts.some((part) => part === "." || part === "..")) {
		throw new Error("Path may not contain . or .. segments")
	}
	return parts.join("/")
}

async function resolveWorkspacePath(
	path: string,
	opts: { root: string; mustExist?: boolean; forWrite?: boolean },
): Promise<{ absolute: string; relative: string; canonicalRelative: string }> {
	const relative = cleanWorkspaceRelativePath(path)
	const base = resolve(opts.root)
	const absolute = relative ? resolve(base, ...relative.split("/")) : base
	if (absolute !== base && !absolute.startsWith(`${base}${sep}`)) {
		throw new Error("Path escapes @/")
	}
	// Authorize the requested path before inspecting it or creating any parent directories.
	assertNotProtected(relative, opts.forWrite)
	const [realBase, realTarget] = await Promise.all([
		realpath(base),
		opts.mustExist ? realpath(absolute) : canonicalWritePath(absolute),
	])
	if (realTarget !== realBase && !realTarget.startsWith(`${realBase}${sep}`)) {
		throw new Error("Path escapes @/")
	}
	const canonicalRelative = pathRelative(realBase, realTarget)
	assertNotProtected(canonicalRelative, opts.forWrite)
	return { absolute, relative, canonicalRelative }
}

/** Resolve missing descendants without mkdir: a rejected write must leave the filesystem untouched. */
async function canonicalWritePath(path: string): Promise<string> {
	try {
		return await realpath(path)
	} catch (err: unknown) {
		if (errorCode(err) !== "ENOENT") throw err
		const entry = await lstat(path).catch((error: unknown) => {
			if (errorCode(error) !== "ENOENT") throw error
			return null
		})
		// An existing, dangling symlink must not become a write through an unchecked destination.
		if (entry) throw err
		return join(await canonicalWritePath(dirname(path)), basename(path))
	}
}

async function workspaceEntryFor(relative: string, absolute: string): Promise<WorkspaceFileEntry> {
	const info = await stat(absolute)
	const name = basename(absolute)
	const extension = info.isFile() ? extname(name).toLowerCase() : ""
	return {
		name,
		path: relative,
		type: info.isDirectory() ? "dir" : "file",
		sizeBytes: info.isFile() ? info.size : null,
		updatedAt: info.mtime.toISOString(),
		extension,
		textLike: info.isFile() && isTextLike(name),
		image: info.isFile() && isImage(name),
	}
}

function isTextLike(path: string): boolean {
	return TEXT_EXTENSIONS.has(extname(path).toLowerCase())
}

function isImage(path: string): boolean {
	return extname(path).toLowerCase() in IMAGE_TYPES
}

function assertNotProtected(path: string, write = false): void {
	if (isProtectedWorkspacePath(path, write)) throw new Error("Path is managed by Clara and is not available in Files")
}

function isOtherUserPath(path: string): boolean {
	const [scope, owner] = path.split("/")
	return scope === "users" && owner !== undefined && owner !== currentUserId()
}

function isProtectedWorkspacePath(path: string, write: boolean): boolean {
	const normalized = cleanWorkspaceRelativePath(path)
	if (isOtherUserPath(normalized)) return true
	// Keep profile/container roots stable and managed identity history immutable.
	if (write) {
		const parts = normalized.split("/")
		if (normalized === "users" || normalized === "shared") return true
		if (parts[0] === "users" && (parts.length === 2 || parts[2] === "identity")) return true
	}
	return PROTECTED_PATHS.some((pattern) => pattern.test(normalized))
}

function joinRelative(parent: string, name: string): string {
	return parent ? `${parent}/${name}` : name
}

function parentRelative(path: string): string | null {
	if (!path) return null
	const parts = path.split("/").filter(Boolean)
	parts.pop()
	return parts.length ? parts.join("/") : ""
}

function clamp(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, Math.floor(value)))
}
