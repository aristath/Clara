import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join, extname } from "node:path"
import { homedir } from "node:os"
import { createHash, randomUUID } from "node:crypto"
import { stmts } from "./db"
import type { Asset, ImagePart } from "$lib/types/chat"

export const ASSET_DIR = join(homedir(), ".assistant", "assets")

interface AssetRow {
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
}

export async function saveUploadedAsset(file: File, source: ImagePart["source"] = "upload"): Promise<Asset> {
	const buffer = Buffer.from(await file.arrayBuffer())
	const filename = file.name || "image"
	const mimeType = file.type || mimeFromFilename(filename) || sniffMime(buffer) || "application/octet-stream"
	return saveAssetBuffer(buffer, { filename, mimeType, source })
}

export async function saveAssetBuffer(
	buffer: Buffer,
	opts: { filename: string; mimeType: string; source?: ImagePart["source"] | string | null },
): Promise<Asset> {
	await mkdir(ASSET_DIR, { recursive: true })
	const id = randomUUID()
	const ext = extensionForMime(opts.mimeType) || extname(opts.filename).toLowerCase() || ".bin"
	const storageKey = `${id}${ext}`
	const path = join(ASSET_DIR, storageKey)
	const sha256 = createHash("sha256").update(buffer).digest("hex")
	const dimensions = readImageDimensions(buffer, opts.mimeType)
	const now = Date.now()

	await writeFile(path, buffer)
	stmts.insertAsset.run(
		id,
		storageKey,
		opts.filename,
		opts.mimeType,
		buffer.byteLength,
		sha256,
		dimensions.width,
		dimensions.height,
		opts.source ?? null,
		now,
	)

	return assetFromRow({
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
	})
}

export function getAsset(id: string): Asset | null {
	const row = stmts.getAsset.get(id) as AssetRow | undefined
	return row ? assetFromRow(row) : null
}

export function getAssetPath(id: string): string | null {
	const row = stmts.getAsset.get(id) as AssetRow | undefined
	return row ? join(ASSET_DIR, row.storage_key) : null
}

export function getAssetLocalPath(id: string): string {
	const path = getAssetPath(id)
	if (!path) throw new Error(`Asset '${id}' not found`)
	return path
}

// Asset content is immutable (write-once, never mutated), so the data URL is
// safe to memoize indefinitely. Bounded with FIFO eviction so a long-lived
// process doesn't accumulate hundreds of MB of base64 strings — chat history
// can reference the same image many times across turns.
const DATA_URL_CACHE_LIMIT = 64
const dataUrlCache = new Map<string, string>()

export async function getAssetDataUrl(id: string): Promise<string> {
	const cached = dataUrlCache.get(id)
	if (cached !== undefined) {
		// Move to end of insertion order so it's evicted last under FIFO.
		dataUrlCache.delete(id)
		dataUrlCache.set(id, cached)
		return cached
	}
	const row = stmts.getAsset.get(id) as AssetRow | undefined
	if (!row) throw new Error(`Asset '${id}' not found`)
	const buffer = await readFile(join(ASSET_DIR, row.storage_key))
	const dataUrl = `data:${row.mime_type};base64,${buffer.toString("base64")}`
	if (dataUrlCache.size >= DATA_URL_CACHE_LIMIT) {
		const firstKey = dataUrlCache.keys().next().value
		if (firstKey !== undefined) dataUrlCache.delete(firstKey)
	}
	dataUrlCache.set(id, dataUrl)
	return dataUrl
}

export function assetToImagePart(asset: Asset, source?: ImagePart["source"]): ImagePart {
	return {
		type: "image",
		assetId: asset.id,
		mimeType: asset.mimeType,
		filename: asset.filename,
		url: asset.url,
		width: asset.width ?? null,
		height: asset.height ?? null,
		sizeBytes: asset.sizeBytes,
		source: source ?? (asset.source as ImagePart["source"] | undefined),
	}
}

function assetFromRow(row: AssetRow): Asset {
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
	}
}

function mimeFromFilename(filename: string): string | null {
	const ext = extname(filename).toLowerCase()
	if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg"
	if (ext === ".png") return "image/png"
	if (ext === ".gif") return "image/gif"
	if (ext === ".webp") return "image/webp"
	if (ext === ".svg") return "image/svg+xml"
	return null
}

function extensionForMime(mimeType: string): string | null {
	if (mimeType === "image/jpeg") return ".jpg"
	if (mimeType === "image/png") return ".png"
	if (mimeType === "image/gif") return ".gif"
	if (mimeType === "image/webp") return ".webp"
	if (mimeType === "image/svg+xml") return ".svg"
	return null
}

function sniffMime(buffer: Buffer): string | null {
	if (buffer.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return "image/png"
	if (buffer.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg"
	if (buffer.subarray(0, 6).toString("ascii") === "GIF87a" || buffer.subarray(0, 6).toString("ascii") === "GIF89a") return "image/gif"
	if (buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp"
	return null
}

function readImageDimensions(buffer: Buffer, mimeType: string): { width: number | null; height: number | null } {
	try {
		if (mimeType === "image/png" && buffer.length >= 24) {
			return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
		}
		if (mimeType === "image/gif" && buffer.length >= 10) {
			return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) }
		}
		if (mimeType === "image/jpeg") return readJpegDimensions(buffer)
	} catch {
		return { width: null, height: null }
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
