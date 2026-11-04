import { deleteMediaFiles } from "./media-deletion"
import { canRegenerateMedia } from "./media-regeneration"
import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { createReadStream } from "node:fs"
import { tmpdir } from "node:os"
import { basename, extname, join } from "node:path"
import { promisify } from "node:util"
import { firstNonEmpty } from "@clara/shared"
import { mediaCatalog, visibleMediaRecord, visibleMediaRecords, type VisibleMediaRecord } from "./media-catalog"
import { MediaPublishedError, requestedMediaPrompt, type MediaRecord } from "./media-records.ts"
import type { MediaProvenance } from "./media-records.ts"
export type { MediaProvenance } from "./media-records.ts"
import { userDataDir } from "../core/users"
import type { Asset, ImagePart } from "$lib/types/chat"

import { mediaQuery, mediaUpload, mediaFacts } from "./media-engine"
import { GoTransportError } from "../core/go-engine"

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
		recover?: boolean
	},
): Promise<Asset> {
	return publish(() =>
		mediaUpload<MediaRecord>(
			{ directory: assetDir(), now: Date.now(), options: { ...opts, id: opts.id ?? randomUUID(), buffer: true } },
			[buffer],
		),
	)
}

/** Retain produced bytes through local storage repair, without repeating their producer. */
export async function saveProducedAssetBuffer(
	buffer: Buffer,
	opts: Parameters<typeof saveAssetBuffer>[1],
): Promise<Asset> {
	const prepared = { ...opts, id: opts.id ?? randomUUID(), recover: true }
	return retainProducedAsset(prepared.id, () => saveAssetBuffer(buffer, prepared))
}

async function retainProducedAsset(id: string, save: () => Promise<Asset>): Promise<Asset> {
	let reported = false
	for (;;) {
		try {
			return await save()
		} catch (error) {
			if (
				!(error instanceof MediaPublishedError) &&
				!(error instanceof GoTransportError && error.recoverable) &&
				typeof (error as NodeJS.ErrnoException)?.errno !== "number"
			)
				throw new Error(
					`Media publication ${id} needs repair: ${error instanceof Error ? error.message : String(error)}. The producing action has finished; do not repeat it to fix saving.`,
					{ cause: error },
				)
			if (!reported) {
				console.warn(`Media publication ${id} is pending; retaining produced bytes for local recovery.`)
				reported = true
			}
			await new Promise((resolve) => setTimeout(resolve, 250))
		}
	}
}

/** Store an upload incrementally; incomplete transfers cannot publish metadata. */
export async function saveAssetStream(
	content: AsyncIterable<Uint8Array>,
	opts: Pick<Parameters<typeof saveAssetBuffer>[1], "filename" | "mimeType" | "source">,
): Promise<Asset> {
	return publish(() =>
		mediaUpload<MediaRecord>(
			{ directory: assetDir(), now: Date.now(), options: { ...opts, id: randomUUID(), stream: true } },
			content,
		),
	)
}

async function publish(work: () => MediaRecord | Promise<MediaRecord>): Promise<Asset> {
	try {
		const row = await work()
		mediaCatalog().invalidate()
		return assetFromRecord(row)
	} catch (error) {
		if ((error as { published?: boolean }).published) {
			mediaCatalog().invalidate()
			throw new MediaPublishedError(error)
		}
		throw error
	}
}

export function getAsset(id: string): Asset | null {
	const visible = visibleMediaRecord(id)
	return visible ? assetFromVisibleRecord(visible) : null
}

/** Viewing/attaching reuses owned bytes; uploads and generators retain separate IDs. */
export async function reuseOrSaveImage(
	buffer: Buffer,
	opts: Omit<Parameters<typeof saveAssetBuffer>[1], "id">,
	sourcePath?: string,
): Promise<Asset> {
	mediaCatalog().observe()
	return publish(() =>
		mediaQuery<MediaRecord>({
			op: "reuse",
			directory: assetDir(),
			now: Date.now(),
			data: buffer.toString("base64"),
			sourcePath,
			options: { ...opts, id: randomUUID(), buffer: true },
		}),
	)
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
	recover = false,
): Promise<Asset> {
	const info = await stat(path)
	if (!info.isFile()) throw new Error("Media source must be a regular file")
	// Open only when the destination is ready; iteration owns errors and closure.
	async function* content() {
		yield* createReadStream(path)
	}
	return publish(() =>
		mediaUpload<MediaRecord>(
			{
				directory: assetDir(),
				now: Date.now(),
				options: { id, filename, mimeType, source: "tool", provenance, nsfw, stream: true, recover },
			},
			content(),
		),
	)
}

/** Keep the producer's file until its stable asset publication is confirmed. */
export function saveProducedAssetFile(
	path: string,
	filename: string,
	mimeType: string,
	id = randomUUID(),
): Promise<Asset> {
	return retainProducedAsset(id, () => saveAssetFile(path, filename, mimeType, undefined, false, id, true))
}

export function validAssetFilename(value: unknown): string {
	return mediaQuery({ op: "filename", value })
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
		...(visible.shared ? { origin: "clara-subconscious" as const } : {}),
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
	return mediaFacts(buffer.subarray(0, 64).toString("base64")).mimeType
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

export function readImageDimensions(buffer: Buffer, mimeType: string): { width: number | null; height: number | null } {
	return mediaFacts(buffer.toString("base64"), mimeType).dimensions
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
