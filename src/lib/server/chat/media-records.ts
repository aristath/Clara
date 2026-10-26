import {
	constants,
	closeSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	openSync,
	readFileSync,
	readdirSync,
	rmSync,
	watch,
	type FSWatcher,
} from "node:fs"
import { basename, join } from "node:path"
import { assertRealDirectory, writeAtomicFile } from "../files/atomic.ts"

export interface MediaProvenance {
	tool: string
	prompt?: string | null
	job_id?: string | null
	backend_job_id?: string | null
	session_id?: string | null
	parameters?: Record<string, unknown> | null
	[key: string]: unknown
}

/** Original creative input, before a generator adds identity/style or expands a story. */
export function requestedMediaPrompt(provenance: MediaProvenance | null | undefined): string | null {
	if (typeof provenance?.parameters?.prompt === "string") return provenance.parameters.prompt
	const request = provenance?.parameters?.request
	if (
		provenance?.tool === "generate_comic_strip" &&
		request &&
		typeof request === "object" &&
		!Array.isArray(request)
	) {
		const story = (request as Record<string, unknown>).story
		if (typeof story === "string") return story
	}
	return typeof provenance?.prompt === "string" ? provenance.prompt : null
}

/** The sidecar is the complete persistent record; paths and URLs are derived. */
export interface MediaRecord {
	id: string
	storageKey: string
	filename: string
	mimeType: string
	sizeBytes: number
	sha256: string
	width: number | null
	height: number | null
	source: string | null
	createdAt: number
	description: string
	people: string[]
	tags: string[]
	provenance: MediaProvenance | null
	/** Derivatives created exclusively for this media item. Shared uses prevent cascading deletion. */
	ownedAssetIds?: string[]
	nsfw?: boolean
	deleted?: boolean
	[key: string]: unknown
}

export function safeMediaName(value: unknown): value is string {
	return (
		typeof value === "string" &&
		!!value &&
		value !== "." &&
		value !== ".." &&
		basename(value) === value &&
		!value.includes("\\") &&
		![...value].some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
	)
}

export function parseMediaRecord(text: string, id: string): MediaRecord {
	const value = JSON.parse(text) as MediaRecord
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		value.id !== id ||
		!safeMediaName(id) ||
		!safeMediaName(value.storageKey) ||
		(value.ownedAssetIds !== undefined &&
			(!Array.isArray(value.ownedAssetIds) || !value.ownedAssetIds.every(safeMediaName))) ||
		![value.filename, value.mimeType, value.sha256, value.description].every((v) => typeof v === "string") ||
		![value.sizeBytes, value.createdAt].every((v) => typeof v === "number" && Number.isFinite(v)) ||
		![value.width, value.height].every((v) => v === null || (typeof v === "number" && Number.isFinite(v))) ||
		!(value.source === null || typeof value.source === "string") ||
		![value.people, value.tags].every((v) => Array.isArray(v) && v.every((label) => typeof label === "string")) ||
		!(value.provenance === null || (typeof value.provenance === "object" && !Array.isArray(value.provenance))) ||
		!(value.nsfw === undefined || typeof value.nsfw === "boolean") ||
		!(value.deleted === undefined || typeof value.deleted === "boolean")
	)
		throw new Error(`Invalid media metadata for ${id}`)
	return value
}

export function readMediaRecordFile(path: string, id: string): MediaRecord {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
	try {
		if (!fstatSync(fd).isFile()) throw new Error("Media metadata must be a regular file")
		return parseMediaRecord(readFileSync(fd, "utf8"), id)
	} finally {
		closeSync(fd)
	}
}

function missing(error: unknown): boolean {
	return (error as NodeJS.ErrnoException)?.code === "ENOENT"
}

export class MediaPublishedError extends Error {
	constructor(cause: unknown) {
		super("Media metadata was applied, but saving did not finish. Please retry.", { cause })
	}
}

/** One process owns writes. Synchronous read/modify/replace serializes each patch without an await gap. */
export class MediaCatalog {
	readonly directory: string
	private records = new Map<string, MediaRecord>()
	private signatures = new Map<string, string>()
	private warnings = new Set<string>()
	private scannedAt = -Infinity
	private dirty = true
	private watcher?: FSWatcher

	constructor(directory: string) {
		this.directory = directory
	}

	path(id: string): string {
		if (!safeMediaName(id)) throw new Error("Invalid asset ID")
		return join(this.directory, `${id}.meta.json`)
	}

	private signature(path: string): string {
		try {
			const info = lstatSync(path)
			return `${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`
		} catch (error) {
			if (missing(error)) return "missing"
			return "unreadable"
		}
	}

	private warn(id: string): void {
		if (this.warnings.has(id)) return
		this.warnings.add(id)
		console.warn(`Media metadata unavailable for ${id} in ${this.directory}; retaining recoverable data.`)
	}

	private read(id: string): MediaRecord | null {
		const path = this.path(id)
		assertRealDirectory(this.directory)
		const signature = this.signature(path) + ":" + this.signature(`${path}.bak`)
		if (this.signatures.get(id) === signature) return this.records.get(id) ?? null
		this.signatures.set(id, signature)
		try {
			const record = readMediaRecordFile(path, id)
			this.records.set(id, record)
			this.warnings.delete(id)
			return record
		} catch (primaryError) {
			try {
				const backup = readMediaRecordFile(`${path}.bak`, id)
				// The process may have a newer valid revision than the previous-revision backup.
				const cached = this.records.get(id)
				const record = backup.deleted ? backup : (cached ?? backup)
				this.records.set(id, record)
				this.warn(id)
				return record
			} catch (backupError) {
				if (missing(primaryError) && missing(backupError)) {
					this.records.delete(id)
					return null
				}
				this.warn(id)
				return this.records.get(id) ?? null
			}
		}
	}

	get(id: string): MediaRecord | null {
		if (!safeMediaName(id)) return null
		const record = this.read(id)
		return record && !record.deleted ? structuredClone(record) : null
	}

	list(): MediaRecord[] {
		// Watch events are hints; polling also covers dropped events and directory replacement.
		if (this.dirty || Date.now() - this.scannedAt >= 1000) this.refresh()
		return [...this.records.values()].filter((record) => !record.deleted).map((record) => structuredClone(record))
	}

	private refresh(): void {
		assertRealDirectory(this.directory)
		let names: string[]
		try {
			names = readdirSync(this.directory)
		} catch (error) {
			if (!missing(error)) this.warn("catalogue")
			// A removed directory must not keep serving stale owned entries.
			if (missing(error)) {
				this.records.clear()
				this.signatures.clear()
			}
			this.scannedAt = Date.now()
			return
		}
		if (!this.watcher) {
			try {
				this.watcher = watch(this.directory, (_event, name) => {
					if (!name || /\.meta\.json(?:\.bak)?$/.test(name)) {
						this.dirty = true
					}
				})
				this.watcher.unref()
				const failed = () => {
					this.watcher?.close()
					this.watcher = undefined
					this.dirty = true
				}
				this.watcher.on("error", failed)
			} catch {
				/* A later poll retries; watches are never the source of truth. */
			}
		}
		const ids = new Set(
			names.flatMap((name) => {
				const match = /^(.*)\.meta\.json(?:\.bak)?$/.exec(name)
				return match && safeMediaName(match[1]) ? [match[1]] : []
			}),
		)
		for (const id of ids) {
			const record = this.read(id)
			if (record?.deleted) {
				try {
					this.finishDeletion(record)
				} catch {
					this.warn(id)
				}
			}
		}
		for (const id of this.records.keys())
			if (!ids.has(id)) {
				this.records.delete(id)
				this.signatures.delete(id)
			}
		this.dirty = false
		this.scannedAt = Date.now()
	}

	create(record: MediaRecord): void {
		const path = this.path(record.id)
		const text = JSON.stringify(record, null, 2) + "\n"
		const normalized = parseMediaRecord(text, record.id)
		if (this.read(record.id)) throw new Error("Asset ID already exists")
		let published = false
		try {
			writeAtomicFile(path, text, true, () => {
				published = true
				this.applied(normalized)
			})
			writeAtomicFile(`${path}.bak`, text, true)
		} catch (error) {
			if (published) throw new MediaPublishedError(error)
			throw error
		}
	}

	update(id: string, patch: object): MediaRecord | null {
		const previous = this.get(id)
		if (!previous) return null
		const record = { ...previous, ...patch, id }
		const path = this.path(id)
		const text = JSON.stringify(record, null, 2) + "\n"
		const normalized = parseMediaRecord(text, id)
		let published = false
		try {
			writeAtomicFile(`${path}.bak`, JSON.stringify(previous, null, 2) + "\n")
			writeAtomicFile(path, text, false, () => {
				published = true
				this.applied(normalized)
			})
		} catch (error) {
			if (published) throw new MediaPublishedError(error)
			throw error
		}
		return structuredClone(normalized)
	}

	delete(id: string): boolean {
		if (!safeMediaName(id)) return false
		const previous = this.read(id)
		if (!previous) return false
		const record = { ...previous, deleted: true }
		const text = JSON.stringify(record, null, 2) + "\n"
		// Both recovery sources carry the deletion before any media bytes are removed.
		writeAtomicFile(`${this.path(id)}.bak`, text)
		writeAtomicFile(this.path(id), text, false, () => this.applied(record))
		this.finishDeletion(record)
		return true
	}

	private finishDeletion(record: MediaRecord): void {
		rmSync(join(this.directory, record.storageKey), { force: true })
		// Keep the deletion marker until its backup and bytes are gone; restart can finish cleanup.
		rmSync(`${this.path(record.id)}.bak`, { force: true })
		this.flushDirectory()
		rmSync(this.path(record.id), { force: true })
		this.flushDirectory()
		this.records.delete(record.id)
		this.signatures.delete(record.id)
	}

	private flushDirectory(): void {
		const fd = openSync(this.directory, constants.O_RDONLY | constants.O_DIRECTORY)
		try {
			fsyncSync(fd)
		} finally {
			closeSync(fd)
		}
	}

	private applied(record: MediaRecord): void {
		this.records.set(record.id, record)
		this.signatures.delete(record.id)
		this.warnings.delete(record.id)
		this.dirty = true
	}

	close(): void {
		this.watcher?.close()
		this.watcher = undefined
	}
}
