import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"
import { mkdir, open, readFile, readdir, rename, rm, stat } from "node:fs/promises"
import { join } from "node:path"
import { errorCode } from "@clara/shared"
import { edgeDir } from "./identity"
import { sanitizeUserId } from "$lib/server/core/users"
import { cleanWorkspaceRelativePath, publishWorkspaceStagedFile } from "$lib/server/files/workspace"
import { getAsset, savePipeUploadedAsset } from "$lib/server/chat/assets"
import {
	AudioTranscriptionError,
	audioTranscriptionLimits,
	transcribePipeUploadAudio,
	type AudioTranscript,
	type AudioTranscriptionProfile,
} from "$lib/server/audio/transcription"

const MAX_WORKSPACE_BYTES = 512 * 1024 * 1024
const MAX_ASSET_BYTES = 32 * 1024 * 1024
const MAX_CHUNK_BYTES = 256 * 1024
const RETENTION_MS = 24 * 60 * 60 * 1000
const MAX_INCOMPLETE_UPLOADS = 16
const MAX_RESERVED_BYTES = 1024 * 1024 * 1024
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const SHA256 = /^[0-9a-f]{64}$/i
const locks = new Map<string, Promise<void>>()
const activeTranscriptions = new Map<string, AbortController>()
const cancellationRequests = new Set<string>()
let lastCleanup = 0

export interface UploadInit {
	uploadId: string
	source: "asset" | "workspace"
	path?: string
	filename: string
	mimeType: string
	sizeBytes: number
	fileSha256: string
	overwrite: boolean
	transcribeAudio?: boolean
	transcriptionProfile?: AudioTranscriptionProfile
}

interface UploadRecord extends UploadInit {
	createdAt: number
	updatedAt: number
	complete?: boolean
	result?: Record<string, unknown>
}

export interface UploadAck {
	uploadId: string
	nextOffset: number
	complete?: boolean
	cancelled?: boolean
	result?: Record<string, unknown>
}

export class UploadError extends Error {
	constructor(
		public readonly reason: string,
		public readonly nextOffset?: number,
	) {
		super(reason)
	}
}

export async function beginPipeUpload(userId: string, input: UploadInit): Promise<UploadAck> {
	const record = validateInit(input)
	await maybeCleanupUploads()
	return withUploadLock(userId, record.uploadId, async () => {
		const paths = uploadPaths(userId, record.uploadId)
		await mkdir(paths.dir, { recursive: true, mode: 0o700 })
		const existing = await loadRecord(paths.meta)
		if (existing) {
			if (!sameUpload(existing, record)) throw new UploadError("upload_id_conflict")
			if (existing.complete) {
				return {
					uploadId: record.uploadId,
					nextOffset: record.sizeBytes,
					complete: true,
					result: existing.result,
				}
			}
			const nextOffset = await stagedSize(paths.part)
			if (nextOffset > record.sizeBytes) throw new UploadError("staging_corrupt")
			return { uploadId: record.uploadId, nextOffset }
		}
		if (record.source === "asset" && getAsset(record.uploadId)) throw new UploadError("upload_id_conflict")
		await enforceStagingQuota(paths.dir, record.sizeBytes)
		await writeDurably(paths.part, Buffer.alloc(0), "w")
		await saveRecord(paths.meta, { ...record, createdAt: Date.now(), updatedAt: Date.now() })
		return { uploadId: record.uploadId, nextOffset: 0 }
	})
}

export async function appendPipeUpload(
	userId: string,
	uploadId: string,
	offset: number,
	data: Buffer,
	final: boolean,
	services: UploadServices = DEFAULT_UPLOAD_SERVICES,
): Promise<UploadAck> {
	validateUploadId(uploadId)
	if (!Number.isSafeInteger(offset) || offset < 0) throw new UploadError("invalid_offset")
	if (data.byteLength > MAX_CHUNK_BYTES) throw new UploadError("chunk_too_large")
	return withUploadLock(userId, uploadId, async () => {
		const paths = uploadPaths(userId, uploadId)
		const record = await loadRecord(paths.meta)
		if (!record) throw new UploadError("upload_not_found")
		if (record.complete) {
			return { uploadId, nextOffset: record.sizeBytes, complete: true, result: record.result }
		}
		const current = await stagedSize(paths.part)
		if (offset !== current) throw new UploadError("offset_mismatch", current)
		if (current + data.byteLength > record.sizeBytes) throw new UploadError("size_exceeded", current)
		if (data.byteLength) await writeDurably(paths.part, data, "a")
		const nextOffset = current + data.byteLength
		record.updatedAt = Date.now()
		await saveRecord(paths.meta, record)
		if (!final) return { uploadId, nextOffset }
		if (nextOffset !== record.sizeBytes) throw new UploadError("size_mismatch", nextOffset)
		const actualSha256 = await sha256File(paths.part)
		if (actualSha256 !== record.fileSha256) {
			await writeDurably(paths.part, Buffer.alloc(0), "w")
			record.updatedAt = Date.now()
			await saveRecord(paths.meta, record)
			throw new UploadError("checksum_mismatch", 0)
		}
		const transcriptionKey = uploadKey(userId, uploadId)
		const controller = record.transcribeAudio ? new AbortController() : null
		if (controller) {
			activeTranscriptions.set(transcriptionKey, controller)
			if (cancellationRequests.has(transcriptionKey)) controller.abort()
		}
		let result: Record<string, unknown>
		try {
			result = await publishUpload(record, paths.part, services, controller?.signal)
		} finally {
			if (controller && activeTranscriptions.get(transcriptionKey) === controller) {
				activeTranscriptions.delete(transcriptionKey)
			}
		}
		record.complete = true
		record.result = result
		record.updatedAt = Date.now()
		await saveRecord(paths.meta, record)
		await rm(paths.part, { force: true })
		return { uploadId, nextOffset, complete: true, result }
	})
}

export async function cancelPipeUpload(userId: string, uploadId: string): Promise<UploadAck> {
	validateUploadId(uploadId)
	const key = uploadKey(userId, uploadId)
	cancellationRequests.add(key)
	abortPipeUpload(userId, uploadId)
	try {
		return await withUploadLock(userId, uploadId, async () => {
			const paths = uploadPaths(userId, uploadId)
			const record = await loadRecord(paths.meta)
			if (record?.complete) {
				return { uploadId, nextOffset: record.sizeBytes, complete: true, result: record.result }
			}
			await Promise.all([rm(paths.part, { force: true }), rm(paths.meta, { force: true })])
			return { uploadId, nextOffset: 0, cancelled: true }
		})
	} finally {
		cancellationRequests.delete(key)
	}
}

/** Stop expensive work after cancellation or disconnect without deleting a resumable upload. */
export function abortPipeUpload(userId: string, uploadId: string): void {
	activeTranscriptions.get(uploadKey(userId, uploadId))?.abort()
}

function validateInit(input: UploadInit): UploadInit {
	validateUploadId(input.uploadId)
	if (input.source !== "asset" && input.source !== "workspace") throw new UploadError("invalid_source")
	if (!Number.isSafeInteger(input.sizeBytes) || input.sizeBytes < 0) throw new UploadError("invalid_file_size")
	const max = input.source === "asset" ? MAX_ASSET_BYTES : MAX_WORKSPACE_BYTES
	if (input.sizeBytes > max) throw new UploadError("file_too_large")
	const fileSha256 = input.fileSha256.toLowerCase()
	if (!SHA256.test(fileSha256)) throw new UploadError("invalid_hash")
	const filename = safeFilename(input.filename)
	const mimeType = safeMimeType(input.mimeType)
	let path: string | undefined
	if (input.source === "workspace") {
		path = cleanWorkspaceRelativePath(input.path ?? "")
		if (!path) throw new UploadError("path_required")
		if (
			/^(?:edge|users)(?:\/|$)/.test(path) ||
			/^shared\/(?:service-auth|telegram|telegram-state|users)\.json$/.test(path)
		) {
			throw new UploadError("protected_path")
		}
	}
	const transcribeAudio = input.transcribeAudio === true
	if (transcribeAudio && (input.source !== "workspace" || !mimeType.startsWith("audio/"))) {
		throw new UploadError("invalid_transcription_source")
	}
	if (input.transcriptionProfile !== undefined && !transcribeAudio)
		throw new UploadError("invalid_transcription_profile")
	const transcriptionProfile = normalizeTranscriptionProfile(input.transcriptionProfile)
	const maxAudioBytes = audioTranscriptionLimits(transcriptionProfile).maxAudioBytes
	if (transcribeAudio && input.sizeBytes > maxAudioBytes) throw new UploadError("audio_size_invalid")
	return {
		...input,
		filename,
		mimeType,
		fileSha256,
		transcribeAudio,
		...(transcribeAudio ? { transcriptionProfile } : {}),
		...(path ? { path } : {}),
	}
}

export interface UploadServices {
	transcribeAudio(
		stagedPath: string,
		mimeType: string,
		sha256: string,
		profile: AudioTranscriptionProfile,
		signal?: AbortSignal,
	): Promise<AudioTranscript>
}

const DEFAULT_UPLOAD_SERVICES: UploadServices = {
	transcribeAudio: (stagedPath, mimeType, sha256, profile, signal) =>
		transcribePipeUploadAudio(stagedPath, mimeType, sha256, { profile, signal }),
}

async function publishUpload(
	record: UploadRecord,
	stagedPath: string,
	services: UploadServices,
	signal?: AbortSignal,
): Promise<Record<string, unknown>> {
	if (record.source === "workspace") {
		let transcript: AudioTranscript | null = null
		if (record.transcribeAudio) {
			try {
				transcript = await services.transcribeAudio(
					stagedPath,
					record.mimeType,
					record.fileSha256,
					normalizeTranscriptionProfile(record.transcriptionProfile),
					signal,
				)
			} catch (error) {
				if (error instanceof AudioTranscriptionError) throw new UploadError(error.reason, record.sizeBytes)
				throw new UploadError("transcription_failed", record.sizeBytes)
			}
		}
		const entry = await publishWorkspaceStagedFile(record.path!, stagedPath, {
			overwrite: record.overwrite,
			sha256: record.fileSha256,
		})
		return transcript ? { ...entry, ...transcript } : { ...entry }
	}
	const bytes = await readFile(stagedPath)
	const asset = await savePipeUploadedAsset(bytes, {
		uploadId: record.uploadId,
		filename: record.filename,
		mimeType: record.mimeType,
	})
	return { ...asset }
}

function uploadPaths(userId: string, uploadId: string) {
	const dir = join(edgeDir(), "uploads", sanitizeUserId(userId))
	return { dir, part: join(dir, `${uploadId}.part`), meta: join(dir, `${uploadId}.json`) }
}

function uploadKey(userId: string, uploadId: string): string {
	return `${sanitizeUserId(userId)}:${uploadId}`
}

async function loadRecord(path: string): Promise<UploadRecord | null> {
	try {
		return JSON.parse(await readFile(path, "utf8")) as UploadRecord
	} catch (err) {
		if (errorCode(err) === "ENOENT") return null
		throw new UploadError("staging_corrupt")
	}
}

async function saveRecord(path: string, record: UploadRecord): Promise<void> {
	const temporary = `${path}.tmp`
	await writeDurably(temporary, Buffer.from(JSON.stringify(record)), "w")
	await rename(temporary, path)
}

async function writeDurably(path: string, data: Buffer, flag: "a" | "w"): Promise<void> {
	const handle = await open(path, flag, 0o600)
	try {
		await handle.writeFile(data)
		await handle.sync()
	} finally {
		await handle.close()
	}
}

async function stagedSize(path: string): Promise<number> {
	try {
		return (await stat(path)).size
	} catch (err) {
		if (errorCode(err) === "ENOENT") throw new UploadError("staging_corrupt")
		throw err
	}
}

async function sha256File(path: string): Promise<string> {
	const hash = createHash("sha256")
	for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
	return hash.digest("hex")
}

function sameUpload(a: UploadInit, b: UploadInit): boolean {
	return (
		["source", "path", "filename", "mimeType", "sizeBytes", "fileSha256", "overwrite"].every(
			(key) => a[key as keyof UploadInit] === b[key as keyof UploadInit],
		) &&
		(a.transcribeAudio === true) === (b.transcribeAudio === true) &&
		(!a.transcribeAudio ||
			normalizeTranscriptionProfile(a.transcriptionProfile) ===
				normalizeTranscriptionProfile(b.transcriptionProfile))
	)
}

function normalizeTranscriptionProfile(value: unknown): AudioTranscriptionProfile {
	if (value === undefined || value === "voice_note") return "voice_note"
	if (value === "meeting") return "meeting"
	throw new UploadError("invalid_transcription_profile")
}

async function withUploadLock<T>(userId: string, uploadId: string, work: () => Promise<T>): Promise<T> {
	const key = uploadKey(userId, uploadId)
	const previous = locks.get(key) ?? Promise.resolve()
	let release!: () => void
	const current = new Promise<void>((resolve) => (release = resolve))
	const tail = previous.then(() => current)
	locks.set(key, tail)
	await previous
	try {
		return await work()
	} finally {
		release()
		if (locks.get(key) === tail) locks.delete(key)
	}
}

async function maybeCleanupUploads(): Promise<void> {
	const now = Date.now()
	if (now - lastCleanup < 60 * 60 * 1000) return
	lastCleanup = now
	const root = join(edgeDir(), "uploads")
	const users = await readdir(root, { withFileTypes: true }).catch(() => [])
	await Promise.all(
		users
			.filter((entry) => entry.isDirectory())
			.map(async (entry) => {
				const dir = join(root, entry.name)
				const files = await readdir(dir).catch(() => [])
				await Promise.all(
					files.map(async (name) => {
						const path = join(dir, name)
						const info = await stat(path).catch(() => null)
						if (info && now - info.mtimeMs > RETENTION_MS) await rm(path, { force: true })
					}),
				)
			}),
	)
}

async function enforceStagingQuota(dir: string, requestedBytes: number): Promise<void> {
	const names = (await readdir(dir).catch(() => [])).filter((name) => name.endsWith(".json"))
	let incomplete = 0
	let reserved = 0
	for (const name of names) {
		const record = await loadRecord(join(dir, name))
		if (!record || record.complete) continue
		incomplete += 1
		reserved += Number.isSafeInteger(record.sizeBytes) && record.sizeBytes > 0 ? record.sizeBytes : 0
	}
	if (incomplete >= MAX_INCOMPLETE_UPLOADS) throw new UploadError("too_many_uploads")
	if (reserved + requestedBytes > MAX_RESERVED_BYTES) throw new UploadError("upload_quota_exceeded")
}

function validateUploadId(uploadId: string): void {
	if (!UUID.test(uploadId)) throw new UploadError("invalid_upload_id")
}

function safeFilename(value: string): string {
	const clean = [...value.trim()]
		.map((character) => (character === "/" || character === "\\" || character.charCodeAt(0) < 32 ? "_" : character))
		.join("")
		.slice(0, 160)
	if (!clean || clean === "." || clean === "..") throw new UploadError("invalid_filename")
	return clean
}

function safeMimeType(value: string): string {
	const clean = value.trim().toLowerCase()
	if (!/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*(?:;[a-z0-9=._ -]+)?$/.test(clean)) {
		throw new UploadError("invalid_mime_type")
	}
	return clean
}
