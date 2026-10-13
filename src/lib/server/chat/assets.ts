import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { copyFile, mkdir, mkdtemp, open, readFile, realpath, rm, stat, writeFile } from "node:fs/promises"
import { createReadStream } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, extname, join } from "node:path"
import { promisify } from "node:util"
import { firstNonEmpty } from "@clara/shared"
import { getUserStateHandle, stmts } from "../core/user-db"
import { userDataDir } from "../core/users"
import type { Asset, ImagePart } from "$lib/types/chat"

const execFileAsync = promisify(execFile)

function assetDir(): string {
	return join(userDataDir(), "assets")
}

export class UnsupportedImageFormatError extends Error {
	status = 415
}

export class AssetNotFoundError extends Error {
	readonly code = "ASSET_NOT_FOUND"
}

export interface AssetRow {
	id: string
	storage_key: string
	filename: string
	mime_type: string
	size_bytes: number
	sha256: string
	width: number | null
	height: number | null
	source: string | null
	created_at: number
	provenance?: string | null
	description?: string
	people?: string
	tags?: string
}

/** Saved with the asset so provenance survives job-history cleanup and renaming. */
export interface MediaProvenance {
	tool: string
	prompt?: string | null
	job_id?: string | null
	backend_job_id?: string | null
	session_id?: string | null
	parameters?: Record<string, unknown> | null
}

function insertAsset(row: AssetRow, provenance?: MediaProvenance): void {
	getUserStateHandle().db.transaction(() => {
		stmts.insertAsset.run(
			row.id,
			row.storage_key,
			row.filename,
			row.mime_type,
			row.size_bytes,
			row.sha256,
			row.width,
			row.height,
			row.source,
			row.created_at,
		)
		if (provenance)
			getUserStateHandle()
				.db.prepare("UPDATE assets SET provenance = ? WHERE id = ?")
				.run(JSON.stringify(provenance), row.id)
	})()
}

export function getAssetProvenance(id: string): MediaProvenance | null {
	const row = stmts.getAsset.get(id) as AssetRow | undefined
	return row?.provenance ? (JSON.parse(row.provenance) as MediaProvenance) : null
}

export async function saveUploadedAsset(file: File, source: ImagePart["source"] = "upload"): Promise<Asset> {
	const buffer = Buffer.from(await file.arrayBuffer())
	const filename = file.name || "image"
	const mimeType =
		firstNonEmpty(sniffMime(buffer), file.type, mimeFromFilename(filename)) ?? "application/octet-stream"
	const normalized = await normalizeImageForModel(buffer, filename, mimeType)
	return saveAssetBuffer(normalized.buffer, { filename: normalized.filename, mimeType: normalized.mimeType, source })
}

/** Phone upload path: normalize image bytes and use uploadId as the stable asset id. */
export async function savePipeUploadedAsset(
	buffer: Buffer,
	opts: { uploadId: string; filename: string; mimeType: string },
): Promise<Asset> {
	const existing = getAsset(opts.uploadId)
	if (existing) return existing
	const mimeType = sniffMime(buffer)
	if (!mimeType) throw new UnsupportedImageFormatError("The uploaded file is not a supported image")
	const normalized = await normalizeImageForModel(buffer, opts.filename, mimeType)
	return saveAssetBuffer(normalized.buffer, {
		id: opts.uploadId,
		filename: normalized.filename,
		mimeType: normalized.mimeType,
		source: "upload",
	})
}

export async function saveAssetBuffer(
	buffer: Buffer,
	opts: { id?: string; filename: string; mimeType: string; source?: string | null; provenance?: MediaProvenance },
): Promise<Asset> {
	await mkdir(assetDir(), { recursive: true })
	const id = opts.id ?? randomUUID()
	const ext = firstNonEmpty(extensionForMime(opts.mimeType), extname(opts.filename).toLowerCase()) ?? ".bin"
	const storageKey = `${id}${ext}`
	const path = join(assetDir(), storageKey)
	const sha256 = createHash("sha256").update(buffer).digest("hex")
	const dimensions = readImageDimensions(buffer, opts.mimeType)
	const now = Date.now()

	await writeFile(path, buffer, { flag: "wx" })
	const row: AssetRow = {
		id,
		storage_key: storageKey,
		filename: opts.filename,
		mime_type: opts.mimeType,
		size_bytes: buffer.byteLength,
		sha256,
		width: dimensions.width,
		height: dimensions.height,
		source: opts.source ?? null,
		created_at: now,
	}
	try {
		insertAsset(row, opts.provenance)
	} catch (error) {
		await rm(path, { force: true })
		throw error
	}
	return assetFromRow(row)
}

export function getAsset(id: string): Asset | null {
	const row = stmts.getAsset.get(id) as AssetRow | undefined
	return row ? assetFromRow(row) : null
}

const pendingImageImports = new Map<string, Promise<Asset>>()

async function realPathOrNull(path: string): Promise<string | null> {
	try {
		return await realpath(path)
	} catch (error) {
		if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) return null
		throw error
	}
}

/** Viewing/attaching reuses owned bytes; uploads and generators still create their own assets. */
export async function reuseOrSaveImage(
	buffer: Buffer,
	opts: Omit<Parameters<typeof saveAssetBuffer>[1], "id">,
	sourcePath?: string,
): Promise<Asset> {
	const directory = assetDir()
	const db = getUserStateHandle().db
	const sha256 = createHash("sha256").update(buffer).digest("hex")
	// A known file retains its specific identity, even if other assets share its bytes.
	if (sourcePath) {
		const [path, root] = await Promise.all([realPathOrNull(sourcePath), realPathOrNull(directory)])
		if (path && root && dirname(path) === root) {
			const row = db.prepare("SELECT * FROM assets WHERE storage_key = ?").get(basename(path)) as
				| AssetRow
				| undefined
			if (row?.sha256 === sha256 && row.mime_type === opts.mimeType) return assetFromRow(row)
		}
	}
	const key = `${directory}:${sha256}:${opts.mimeType}`
	const pending = pendingImageImports.get(key)
	if (pending) return pending
	const importing = (async () => {
		// Materialize rows before awaiting filesystem checks; do not hold a SQLite cursor open.
		const rows = db
			.prepare("SELECT * FROM assets WHERE sha256 = ? AND mime_type = ? ORDER BY created_at, id")
			.all(sha256, opts.mimeType) as AssetRow[]
		for (const row of rows) {
			try {
				const info = await stat(join(directory, row.storage_key))
				if (info.isFile() && info.size === buffer.length) return assetFromRow(row)
			} catch (error) {
				if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error
			}
		}
		return saveAssetBuffer(buffer, opts)
	})()
	pendingImageImports.set(key, importing)
	try {
		return await importing
	} finally {
		pendingImageImports.delete(key)
	}
}

/** Immutable transfer identity used to bind a remote download to its stored bytes. */
export function getAssetWithSha256(id: string): (Asset & { sha256: string }) | null {
	const row = stmts.getAsset.get(id) as AssetRow | undefined
	return row ? { ...assetFromRow(row), sha256: row.sha256 } : null
}

export function listAssets(limit = 100): Asset[] {
	return (stmts.listAssets.all(limit) as AssetRow[]).map(assetFromRow)
}

/** Publish a file of any type without buffering large videos in memory. */
export async function saveAssetFile(
	path: string,
	filename: string,
	mimeType: string,
	provenance?: MediaProvenance,
): Promise<Asset> {
	const info = await stat(path)
	if (!info.isFile()) throw new Error("Media source must be a regular file")
	await mkdir(assetDir(), { recursive: true })
	const id = randomUUID()
	const storageKey = id + (extensionForMime(mimeType) ?? extname(filename).toLowerCase())
	const destination = join(assetDir(), storageKey)
	try {
		await copyFile(path, destination)
		const hash = createHash("sha256")
		for await (const chunk of createReadStream(destination)) hash.update(chunk as Buffer)
		const storedInfo = await stat(destination)
		const handle = await open(destination, "r")
		let dimensions: { width: number | null; height: number | null }
		try {
			const header = Buffer.alloc(64 * 1024)
			const { bytesRead } = await handle.read(header, 0, header.length, 0)
			dimensions = readImageDimensions(header.subarray(0, bytesRead), mimeType)
		} finally {
			await handle.close()
		}
		insertAsset(
			{
				id,
				storage_key: storageKey,
				filename,
				mime_type: mimeType,
				size_bytes: storedInfo.size,
				sha256: hash.digest("hex"),
				width: dimensions.width,
				height: dimensions.height,
				source: "tool",
				created_at: Date.now(),
			},
			provenance,
		)
	} catch (error) {
		await rm(destination, { force: true })
		throw error
	}
	return getAsset(id)!
}

export function validAssetFilename(value: unknown): string {
	if (typeof value !== "string") throw new Error("filename must be a string")
	const name = value.trim()
	if (
		!name ||
		name === "." ||
		name === ".." ||
		Buffer.byteLength(name) > 255 ||
		[...name].some(
			(character) =>
				character === "/" ||
				character === "\\" ||
				character.charCodeAt(0) < 32 ||
				character.charCodeAt(0) === 127,
		)
	)
		throw new Error("Filename must contain 1–255 bytes without path separators or control characters")
	return name
}

export function renameAsset(id: string, filename: string): Asset | null {
	getUserStateHandle().db.prepare("UPDATE assets SET filename = ? WHERE id = ?").run(validAssetFilename(filename), id)
	return getAsset(id)
}

export async function deleteAsset(id: string): Promise<boolean> {
	const path = getAssetPath(id)
	if (!path) return false
	// A missing file is still removable from the catalog; other filesystem errors retain the row.
	await rm(path, { force: true })
	getUserStateHandle().db.prepare("DELETE FROM assets WHERE id = ?").run(id)
	dataUrlCache.delete(`${userDataDir()}:${id}`)
	return true
}

export function getAssetPath(id: string): string | null {
	const row = stmts.getAsset.get(id) as AssetRow | undefined
	return row ? join(assetDir(), row.storage_key) : null
}

export function getAssetLocalPath(id: string): string {
	const path = getAssetPath(id)
	if (!path) throw new AssetNotFoundError(`Asset '${id}' not found`)
	return path
}

// Asset content is immutable (write-once, never mutated), so the data URL is
// safe to memoize indefinitely. Bounded with FIFO eviction so a long-lived
// process doesn't accumulate hundreds of MB of base64 strings — chat history
// can reference the same image many times across turns.
const DATA_URL_CACHE_LIMIT = 64
const dataUrlCache = new Map<string, string>()

export async function getAssetDataUrl(id: string): Promise<string> {
	const cacheKey = `${userDataDir()}:${id}`
	// Check ownership/existence even when bytes were previously cached.
	const row = stmts.getAsset.get(id) as AssetRow | undefined
	if (!row) throw new AssetNotFoundError(`Asset '${id}' not found`)
	const cached = dataUrlCache.get(cacheKey)
	if (cached !== undefined) {
		// Move to end of insertion order so it's evicted last under FIFO.
		dataUrlCache.delete(cacheKey)
		dataUrlCache.set(cacheKey, cached)
		return cached
	}
	const buffer = await readFile(join(assetDir(), row.storage_key))
	const mimeType = firstNonEmpty(sniffMime(buffer)) ?? row.mime_type
	const normalized = await normalizeImageForModel(buffer, row.filename, mimeType)
	const dataUrl = `data:${normalized.mimeType};base64,${normalized.buffer.toString("base64")}`
	if (dataUrlCache.size >= DATA_URL_CACHE_LIMIT) {
		const firstKey = dataUrlCache.keys().next().value
		if (firstKey !== undefined) dataUrlCache.delete(firstKey)
	}
	dataUrlCache.set(cacheKey, dataUrl)
	return dataUrl
}

export function assetFromRow(row: AssetRow): Asset {
	return {
		id: row.id,
		filename: row.filename,
		mimeType: row.mime_type,
		sizeBytes: row.size_bytes,
		url: `/api/assets/${row.id}`,
		width: row.width,
		height: row.height,
		source: row.source,
		createdAt: row.created_at,
		description: row.description ?? "",
		people: row.people ? (JSON.parse(row.people) as string[]) : [],
		tags: row.tags ? (JSON.parse(row.tags) as string[]) : [],
	}
}

function mimeFromFilename(filename: string): string | null {
	const ext = extname(filename).toLowerCase()
	if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg"
	if (ext === ".png") return "image/png"
	if (ext === ".gif") return "image/gif"
	if (ext === ".webp") return "image/webp"
	if (ext === ".avif") return "image/avif"
	if (ext === ".heic") return "image/heic"
	if (ext === ".heif") return "image/heif"
	if (ext === ".svg") return "image/svg+xml"
	return null
}

function extensionForMime(mimeType: string): string | null {
	if (mimeType === "image/jpeg") return ".jpg"
	if (mimeType === "image/png") return ".png"
	if (mimeType === "image/gif") return ".gif"
	if (mimeType === "image/webp") return ".webp"
	if (mimeType === "image/avif") return ".avif"
	if (mimeType === "image/heic") return ".heic"
	if (mimeType === "image/heif") return ".heif"
	if (mimeType === "image/svg+xml") return ".svg"
	return null
}

export function sniffMime(buffer: Buffer): string | null {
	if (buffer.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return "image/png"
	if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg"
	if (buffer.subarray(0, 6).toString("ascii") === "GIF87a" || buffer.subarray(0, 6).toString("ascii") === "GIF89a")
		return "image/gif"
	if (buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WEBP")
		return "image/webp"
	const isoBrand = sniffIsoBmffBrand(buffer)
	if (isoBrand === "avif" || isoBrand === "avis") return "image/avif"
	if (isoBrand === "heic" || isoBrand === "heix" || isoBrand === "hevc" || isoBrand === "hevx") return "image/heic"
	if (isoBrand === "mif1" || isoBrand === "msf1") return "image/heif"
	return null
}

async function normalizeImageForModel(
	buffer: Buffer,
	filename: string,
	mimeType: string,
): Promise<{ buffer: Buffer; filename: string; mimeType: string }> {
	if (!requiresModelImageConversion(mimeType)) return { buffer, filename, mimeType }

	try {
		const converted = await convertImageToPng(buffer, extensionForMime(mimeType) ?? ".img")
		return { buffer: converted, filename: replaceExtension(filename, ".png"), mimeType: "image/png" }
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err)
		throw new UnsupportedImageFormatError(
			`Failed to convert uploaded ${mimeType} image for the local vision model: ${message}`,
		)
	}
}

function requiresModelImageConversion(mimeType: string): boolean {
	return mimeType === "image/avif" || mimeType === "image/heic" || mimeType === "image/heif"
}

async function convertImageToPng(buffer: Buffer, inputExt: string): Promise<Buffer> {
	const dir = await mkdtemp(join(tmpdir(), "assistant-image-"))
	const inputPath = join(dir, `input${inputExt}`)
	const outputPath = join(dir, "output.png")
	const attempts: { command: string; args: string[] }[] = [
		{
			command: "ffmpeg",
			args: [
				"-y",
				"-hide_banner",
				"-loglevel",
				"error",
				"-i",
				inputPath,
				"-frames:v",
				"1",
				"-pix_fmt",
				"rgb24",
				outputPath,
			],
		},
		{ command: "magick", args: [inputPath, outputPath] },
		{ command: "convert", args: [inputPath, outputPath] },
	]
	const errors: string[] = []

	try {
		await writeFile(inputPath, buffer)
		for (const attempt of attempts) {
			try {
				await execFileAsync(attempt.command, attempt.args, { timeout: 60_000, maxBuffer: 1024 * 1024 })
				return await readFile(outputPath)
			} catch (err) {
				if (isMissingCommandError(err)) continue
				const message = err instanceof Error ? err.message : String(err)
				errors.push(`${attempt.command}: ${message}`)
			}
		}
	} finally {
		await rm(dir, { recursive: true, force: true })
	}

	throw new Error(errors.length ? errors.join("; ") : "no image conversion tool is installed")
}

function isMissingCommandError(err: unknown): boolean {
	return typeof err === "object" && err !== null && "code" in err && err.code === "ENOENT"
}

function replaceExtension(filename: string, ext: string): string {
	const currentExt = extname(filename)
	const stem = basename(filename, currentExt) || "image"
	return `${stem}${ext}`
}

function sniffIsoBmffBrand(buffer: Buffer): string | null {
	if (buffer.length < 12 || buffer.subarray(4, 8).toString("ascii") !== "ftyp") return null
	const searchLength = Math.min(buffer.length, 64)
	for (let offset = 8; offset + 4 <= searchLength; offset += 4) {
		const brand = buffer.subarray(offset, offset + 4).toString("ascii")
		if (["avif", "avis", "heic", "heix", "hevc", "hevx", "mif1", "msf1"].includes(brand)) return brand
	}
	return null
}

export function readImageDimensions(buffer: Buffer, mimeType: string): { width: number | null; height: number | null } {
	try {
		if (mimeType === "image/png" && buffer.length >= 24) {
			return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
		}
		if (mimeType === "image/gif" && buffer.length >= 10) {
			return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) }
		}
		if (mimeType === "image/jpeg") return readJpegDimensions(buffer)
		if (mimeType === "image/webp") return readWebpDimensions(buffer)
	} catch {
		return { width: null, height: null }
	}
	return { width: null, height: null }
}

function readWebpDimensions(buffer: Buffer): { width: number | null; height: number | null } {
	for (let offset = 12; offset + 8 <= buffer.length; ) {
		const kind = buffer.toString("ascii", offset, offset + 4)
		const size = buffer.readUInt32LE(offset + 4)
		const start = offset + 8
		if (start + size > buffer.length) break
		if (kind === "VP8X" && size >= 10) {
			return { width: 1 + buffer.readUIntLE(start + 4, 3), height: 1 + buffer.readUIntLE(start + 7, 3) }
		}
		if (kind === "VP8L" && size >= 5 && buffer[start] === 0x2f) {
			const bits = buffer.readUInt32LE(start + 1)
			return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) }
		}
		if (
			kind === "VP8 " &&
			size >= 10 &&
			buffer.subarray(start + 3, start + 6).equals(Buffer.from([0x9d, 0x01, 0x2a]))
		) {
			return { width: buffer.readUInt16LE(start + 6) & 0x3fff, height: buffer.readUInt16LE(start + 8) & 0x3fff }
		}
		offset = start + size + (size % 2)
	}
	return { width: null, height: null }
}

function readJpegDimensions(buffer: Buffer): { width: number | null; height: number | null } {
	let offset = 2
	while (offset < buffer.length) {
		if (buffer[offset] !== 0xff) break
		const marker = buffer[offset + 1]
		const length = buffer.readUInt16BE(offset + 2)
		if (marker >= 0xc0 && marker <= 0xc3 && offset + 8 < buffer.length) {
			return { height: buffer.readUInt16BE(offset + 5), width: buffer.readUInt16BE(offset + 7) }
		}
		offset += 2 + length
	}
	return { width: null, height: null }
}
