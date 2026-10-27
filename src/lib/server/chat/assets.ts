import { deleteMediaFiles } from "./media-deletion"
import { canRegenerateMedia } from "./media-regeneration"
import { execFile } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { copyFile, mkdir, mkdtemp, open, readFile, realpath, rm, stat, writeFile } from "node:fs/promises"
import { constants, createReadStream } from "node:fs"
import { assertRealDirectory } from "../files/atomic.ts"
import { tmpdir } from "node:os"
import { basename, dirname, extname, join } from "node:path"
import { promisify } from "node:util"
import { firstNonEmpty } from "@clara/shared"
import { mediaCatalog, visibleMediaRecord, visibleMediaRecords, type VisibleMediaRecord } from "./media-catalog"
import { MediaPublishedError, requestedMediaPrompt, safeMediaName, type MediaRecord } from "./media-records.ts"
import type { MediaProvenance } from "./media-records.ts"
export type { MediaProvenance } from "./media-records.ts"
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

export function getAssetProvenance(id: string): MediaProvenance | null {
	const visible = visibleMediaRecord(id)
	const provenance = visible?.record.provenance
	if (!provenance) return null
	if (!visible.shared) return provenance
	// Sharing an expression and its prompts does not share the private session or job context.
	return {
		tool: provenance.tool,
		prompt: typeof provenance.prompt === "string" ? provenance.prompt : null,
		parameters: {
			prompt: requestedMediaPrompt(provenance),
		},
	}
}

export async function saveUploadedAsset(file: File, source: ImagePart["source"] = "upload"): Promise<Asset> {
	const buffer = Buffer.from(await file.arrayBuffer())
	const filename = file.name || "image"
	const mimeType =
		firstNonEmpty(sniffMime(buffer), file.type, mimeFromFilename(filename)) ?? "application/octet-stream"
	const normalized = await normalizeImageForModel(buffer, filename, mimeType)
	return saveAssetBuffer(normalized.buffer, { filename: normalized.filename, mimeType: normalized.mimeType, source })
}

export async function saveAssetBuffer(
	buffer: Buffer,
	opts: {
		id?: string
		filename: string
		mimeType: string
		source?: string | null
		provenance?: MediaProvenance
		nsfw?: boolean
		ownedAssetIds?: string[]
	},
): Promise<Asset> {
	assertRealDirectory(assetDir())
	await mkdir(assetDir(), { recursive: true })
	const id = opts.id ?? randomUUID()
	if (!safeMediaName(id)) throw new Error("Invalid asset ID")
	const ext = firstNonEmpty(extensionForMime(opts.mimeType), extname(opts.filename).toLowerCase()) ?? ".bin"
	const storageKey = `${id}${ext}`
	const path = join(assetDir(), storageKey)
	const sha256 = createHash("sha256").update(buffer).digest("hex")
	const dimensions = readImageDimensions(buffer, opts.mimeType)
	const now = Date.now()

	const row: MediaRecord = {
		id,
		storageKey: storageKey,
		filename: opts.filename,
		mimeType: opts.mimeType,
		sizeBytes: buffer.byteLength,
		sha256,
		width: dimensions.width,
		height: dimensions.height,
		source: opts.source ?? null,
		createdAt: now,
		description: "",
		people: [],
		tags: [],
		nsfw: opts.nsfw ?? false,
		...(opts.ownedAssetIds ? { ownedAssetIds: opts.ownedAssetIds } : {}),
		provenance: opts.provenance ?? null,
	}
	let created = false
	try {
		const handle = await open(path, "wx", 0o600)
		created = true
		try {
			await handle.writeFile(buffer)
			await handle.sync()
		} finally {
			await handle.close()
		}
		mediaCatalog().create(row)
	} catch (error) {
		if (created && !(error instanceof MediaPublishedError)) await rm(path, { force: true })
		throw error
	}
	return assetFromRecord(row)
}

/** Store an upload incrementally, publishing its metadata only after all bytes are durable. */
export async function saveAssetStream(
	content: AsyncIterable<Uint8Array>,
	opts: Pick<Parameters<typeof saveAssetBuffer>[1], "filename" | "mimeType" | "source">,
): Promise<Asset> {
	const directory = assetDir()
	assertRealDirectory(directory)
	await mkdir(directory, { recursive: true })
	const id = randomUUID()
	const storageKey = id + (extensionForMime(opts.mimeType) ?? extname(opts.filename).toLowerCase())
	const path = join(directory, storageKey)
	const hash = createHash("sha256")
	const header = Buffer.alloc(64 * 1024)
	let headerBytes = 0
	let sizeBytes = 0
	let created = false
	try {
		const handle = await open(path, "wx", 0o600)
		created = true
		try {
			for await (const chunk of content) {
				await handle.writeFile(chunk)
				hash.update(chunk)
				sizeBytes += chunk.byteLength
				const count = Math.min(chunk.byteLength, header.length - headerBytes)
				if (count > 0) {
					header.set(chunk.subarray(0, count), headerBytes)
					headerBytes += count
				}
			}
			await handle.sync()
		} finally {
			await handle.close()
		}
		const dimensions = readImageDimensions(header.subarray(0, headerBytes), opts.mimeType)
		const row: MediaRecord = {
			id,
			storageKey,
			filename: opts.filename,
			mimeType: opts.mimeType,
			sizeBytes,
			sha256: hash.digest("hex"),
			width: dimensions.width,
			height: dimensions.height,
			source: opts.source ?? "upload",
			createdAt: Date.now(),
			description: "",
			people: [],
			tags: [],
			nsfw: false,
			provenance: null,
		}
		mediaCatalog().create(row)
		return assetFromRecord(row)
	} catch (error) {
		if (created && !(error instanceof MediaPublishedError)) await rm(path, { force: true })
		throw error
	}
}

export function getAsset(id: string): Asset | null {
	const visible = visibleMediaRecord(id)
	return visible ? assetFromVisibleRecord(visible) : null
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
	const catalog = mediaCatalog()
	const sha256 = createHash("sha256").update(buffer).digest("hex")
	// A known file retains its specific identity, even if other assets share its bytes.
	if (sourcePath) {
		const [path, root] = await Promise.all([realPathOrNull(sourcePath), realPathOrNull(directory)])
		if (path && root && dirname(path) === root) {
			const row = catalog.list().find((record) => record.storageKey === basename(path))
			if (row?.sha256 === sha256 && row.mimeType === opts.mimeType) return assetFromRecord(row)
		}
	}
	const key = `${directory}:${sha256}:${opts.mimeType}`
	const pending = pendingImageImports.get(key)
	if (pending) return pending
	const importing = (async () => {
		const rows = catalog
			.list()
			.filter((record) => record.sha256 === sha256 && record.mimeType === opts.mimeType)
			.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
		for (const row of rows) {
			try {
				const info = await stat(join(directory, row.storageKey))
				if (info.isFile() && info.size === buffer.length) return assetFromRecord(row)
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
	const visible = visibleMediaRecord(id)
	return visible ? { ...assetFromVisibleRecord(visible), sha256: visible.record.sha256 } : null
}

export function listAssets(limit = 100): Asset[] {
	return visibleMediaRecords()
		.sort((a, b) => b.record.createdAt - a.record.createdAt || a.record.id.localeCompare(b.record.id))
		.slice(0, limit)
		.map(assetFromVisibleRecord)
}

/** Publish a file of any type without buffering large videos in memory. */
export async function saveAssetFile(
	path: string,
	filename: string,
	mimeType: string,
	provenance?: MediaProvenance,
	nsfw = false,
	id: string = randomUUID(),
): Promise<Asset> {
	if (!safeMediaName(id)) throw new Error("Invalid asset ID")
	const info = await stat(path)
	if (!info.isFile()) throw new Error("Media source must be a regular file")
	assertRealDirectory(assetDir())
	await mkdir(assetDir(), { recursive: true })
	const storageKey = id + (extensionForMime(mimeType) ?? extname(filename).toLowerCase())
	const destination = join(assetDir(), storageKey)
	let copied = false
	try {
		await copyFile(path, destination, constants.COPYFILE_EXCL)
		copied = true
		const hash = createHash("sha256")
		for await (const chunk of createReadStream(destination)) hash.update(chunk as Buffer)
		const storedInfo = await stat(destination)
		const handle = await open(destination, "r")
		let dimensions: { width: number | null; height: number | null }
		try {
			const header = Buffer.alloc(64 * 1024)
			const { bytesRead } = await handle.read(header, 0, header.length, 0)
			dimensions = readImageDimensions(header.subarray(0, bytesRead), mimeType)
			await handle.sync()
		} finally {
			await handle.close()
		}
		mediaCatalog().create({
			id,
			storageKey: storageKey,
			filename,
			mimeType: mimeType,
			sizeBytes: storedInfo.size,
			sha256: hash.digest("hex"),
			width: dimensions.width,
			height: dimensions.height,
			source: "tool",
			createdAt: Date.now(),
			description: "",
			people: [],
			tags: [],
			nsfw,
			provenance: provenance ?? null,
		})
	} catch (error) {
		if (copied && !(error instanceof MediaPublishedError)) await rm(destination, { force: true })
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
	const record = mediaCatalog().update(id, { filename: validAssetFilename(filename) })
	return record ? assetFromRecord(record) : null
}

export async function deleteAsset(id: string): Promise<boolean> {
	const deleted = await deleteMediaFiles(id)
	if (deleted)
		for (const key of dataUrlCache.keys()) if (key.startsWith(`${userDataDir()}:`)) dataUrlCache.delete(key)
	return deleted
}

export function getAssetPath(id: string): string | null {
	const visible = visibleMediaRecord(id)
	return visible ? join(userDataDir(visible.owner), "assets", visible.record.storageKey) : null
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
	// Check visibility/existence even when bytes were previously cached.
	const visible = visibleMediaRecord(id)
	if (!visible) throw new AssetNotFoundError(`Asset '${id}' not found`)
	const row = visible.record
	const cacheKey = `${userDataDir()}:${id}:${visible.owner}:${row.sha256}`
	const cached = dataUrlCache.get(cacheKey)
	if (cached !== undefined) {
		// Move to end of insertion order so it's evicted last under FIFO.
		dataUrlCache.delete(cacheKey)
		dataUrlCache.set(cacheKey, cached)
		return cached
	}
	const buffer = await readFile(join(userDataDir(visible.owner), "assets", row.storageKey))
	const mimeType = firstNonEmpty(sniffMime(buffer)) ?? row.mimeType
	const normalized = await normalizeImageForModel(buffer, row.filename, mimeType)
	const dataUrl = `data:${normalized.mimeType};base64,${normalized.buffer.toString("base64")}`
	if (dataUrlCache.size >= DATA_URL_CACHE_LIMIT) {
		const firstKey = dataUrlCache.keys().next().value
		if (firstKey !== undefined) dataUrlCache.delete(firstKey)
	}
	dataUrlCache.set(cacheKey, dataUrl)
	return dataUrl
}

export function assetFromRecord(row: MediaRecord): Asset {
	return {
		id: row.id,
		filename: row.filename,
		mimeType: row.mimeType,
		sizeBytes: row.sizeBytes,
		url: `/api/assets/${row.id}`,
		width: row.width,
		height: row.height,
		source: row.source,
		createdAt: row.createdAt,
		description: row.description ?? "",
		people: row.people,
		tags: row.tags,
		nsfw: row.nsfw ?? false,
		...(canRegenerateMedia(row.mimeType, row.provenance) ? { canRegenerate: true } : {}),
	}
}

export function assetFromVisibleRecord(visible: VisibleMediaRecord): Asset {
	return {
		...assetFromRecord(visible.record),
		...(visible.shared ? { origin: "clara-subconscious" as const, readOnly: true } : {}),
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

/** A saved source classification follows derived media unless deliberately overridden. */
export function inheritedMediaNsfw(value: unknown, sources: string[] = []): boolean {
	if (value !== undefined && typeof value !== "boolean") throw new Error("nsfw must be a boolean")
	if (typeof value === "boolean") return value
	if (!sources.some(Boolean)) return false
	return visibleMediaRecords().some(
		({ record, owner }) =>
			record.nsfw === true &&
			sources.some(
				(source) => source === record.id || source === join(userDataDir(owner), "assets", record.storageKey),
			),
	)
}
