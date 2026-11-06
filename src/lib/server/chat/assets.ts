import { deleteMediaFiles } from "./media-deletion"
import { randomUUID } from "node:crypto"
import { stat } from "node:fs/promises"
import { createReadStream } from "node:fs"
import { join } from "node:path"
import { mediaCatalog, mediaScope, visibleMediaRecord, type VisibleMediaRecord } from "./media-catalog"
import { MediaPublishedError, type MediaRecord } from "./media-records.ts"
import type { MediaProvenance } from "./media-records.ts"
export type { MediaProvenance } from "./media-records.ts"
import { userDataDir } from "../core/users"
import type { Asset, ImagePart } from "$lib/types/chat"

import { mediaQuery, mediaUpload, mediaFacts } from "./media-engine"
import { GoTransportError } from "../core/go-engine"
import { domainObservations } from "../core/domain-client"

import { processMedia } from "./media-processing"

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
	return mediaQuery({ op: "asset-provenance", ...mediaScope(), id })
}

export async function saveUploadedAsset(file: File, source: ImagePart["source"] = "upload"): Promise<Asset> {
	const buffer = Buffer.from(await file.arrayBuffer())
	const { options, convert } = mediaQuery<{ options: Parameters<typeof saveAssetBuffer>[1]; convert: boolean }>({
		op: "upload-options",
		data: buffer.subarray(0, 64).toString("base64"),
		filename: file.name,
		mimeType: file.type,
		source,
		id: randomUUID(),
	})
	if (!convert) return saveAssetBuffer(buffer, options)
	try {
		return assetFromRecord(
			await processMedia<MediaRecord>({
				op: "upload-image",
				data: buffer.toString("base64"),
				options,
			}),
		)
	} catch (error) {
		if ((error as { code?: string }).code === "UNSUPPORTED_IMAGE_FORMAT")
			throw new UnsupportedImageFormatError((error as Error).message)
		throw error
	}
}

export async function saveAssetBuffer(
	buffer: Buffer,
	opts: {
		id?: string
		filename: string
		mimeType: string
		source?: string | null
		provenance?: MediaProvenance
		ownedAssetIds?: string[]
		recover?: boolean
	},
): Promise<Asset> {
	return publish(() =>
		mediaUpload<Asset>(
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

export async function retainProducedAsset(id: string, save: () => Promise<Asset>): Promise<Asset> {
	const callId = randomUUID()
	domainObservations({ pending: { callId, domain: "media", op: "publish-produced", id } })
	try {
		let reported = false
		for (;;) {
			try {
				return await save()
			} catch (error) {
				if (
					!(error instanceof MediaPublishedError) &&
					!(error instanceof GoTransportError && error.recoverable) &&
					(error as { retryable?: boolean })?.retryable !== true &&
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
	} finally {
		domainObservations({ settled: callId })
	}
}

/** Store an upload incrementally; incomplete transfers cannot publish metadata. */
export async function saveAssetStream(
	content: AsyncIterable<Uint8Array>,
	opts: Pick<Parameters<typeof saveAssetBuffer>[1], "filename" | "mimeType" | "source">,
): Promise<Asset> {
	return publish(() =>
		mediaUpload<Asset>(
			{ directory: assetDir(), now: Date.now(), options: { ...opts, id: randomUUID(), stream: true } },
			content,
		),
	)
}

async function publish(work: () => Asset | Promise<Asset>): Promise<Asset> {
	try {
		const row = await work()
		mediaCatalog().invalidate()
		return row
	} catch (error) {
		if ((error as { published?: boolean }).published) {
			mediaCatalog().invalidate()
			throw new MediaPublishedError(error)
		}
		throw error
	}
}

export function getAsset(id: string): Asset | null {
	return mediaQuery({ op: "asset", ...mediaScope(), id })
}

/** Viewing/attaching reuses owned bytes; uploads and generators retain separate IDs. */
export async function reuseOrSaveImage(
	buffer: Buffer,
	opts: Omit<Parameters<typeof saveAssetBuffer>[1], "id">,
	sourcePath?: string,
): Promise<Asset> {
	mediaCatalog().observe()
	return publish(() =>
		mediaQuery<Asset>({
			op: "reuse-asset",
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
	return mediaQuery({ op: "asset-sha", ...mediaScope(), id })
}

export function listAssets(limit = 100): Asset[] {
	return mediaQuery({ op: "asset-list", ...mediaScope(true), limit })
}

/** Publish a file of any type without buffering large videos in memory. */
export async function saveAssetFile(
	path: string,
	filename: string,
	mimeType: string,
	provenance?: MediaProvenance,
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
		mediaUpload<Asset>(
			{
				directory: assetDir(),
				now: Date.now(),
				options: { id, filename, mimeType, source: "tool", provenance, stream: true, recover },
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
	return retainProducedAsset(id, () => saveAssetFile(path, filename, mimeType, undefined, id, true))
}

export function validAssetFilename(value: unknown): string {
	return mediaQuery({ op: "filename", value })
}

export function renameAsset(id: string, filename: string): Asset | null {
	return mediaQuery({ op: "asset-update", directory: assetDir(), id, value: { filename } })
}

export async function deleteAsset(id: string): Promise<boolean> {
	const deleted = await deleteMediaFiles(id)
	if (deleted)
		for (const key of dataUrlCache.keys()) if (key.startsWith(`${userDataDir()}:`)) dataUrlCache.delete(key)
	return deleted
}

export function getAssetPath(id: string): string | null {
	return mediaQuery({ op: "asset-path", ...mediaScope(), id })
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
	let dataUrl: string
	try {
		dataUrl = await processMedia<string>({ op: "image-data-url", id })
	} catch (error) {
		if ((error as { code?: string }).code === "UNSUPPORTED_IMAGE_FORMAT")
			throw new UnsupportedImageFormatError((error as Error).message)
		throw error
	}
	if (dataUrlCache.size >= DATA_URL_CACHE_LIMIT) {
		const firstKey = dataUrlCache.keys().next().value
		if (firstKey !== undefined) dataUrlCache.delete(firstKey)
	}
	dataUrlCache.set(cacheKey, dataUrl)
	return dataUrl
}

export function assetFromRecord(row: MediaRecord): Asset {
	return mediaQuery({ op: "asset-projection", record: row })
}

export function assetFromVisibleRecord(visible: VisibleMediaRecord): Asset {
	return mediaQuery({ op: "asset-projection", record: visible.record, shared: visible.shared })
}

export function sniffMime(buffer: Buffer): string | null {
	return mediaFacts(buffer.subarray(0, 64).toString("base64")).mimeType
}

export function readImageDimensions(buffer: Buffer, mimeType: string): { width: number | null; height: number | null } {
	return mediaFacts(buffer.toString("base64"), mimeType).dimensions
}
