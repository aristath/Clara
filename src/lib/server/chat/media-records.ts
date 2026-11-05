import { watch, type FSWatcher } from "node:fs"
import { mediaQuery } from "./media-engine"
import type { MediaLibraryDetails } from "@clara/shared"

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
	const input =
		provenance?.tool === "edit_image" ? provenance.parameters?.instruction : provenance?.parameters?.prompt
	if (typeof input === "string") return input
	return typeof provenance?.prompt === "string" ? provenance.prompt : null
}

/** Project only recorded adapter labels and strengths, never private generation context. */
export function recordedMediaAdapters(provenance: MediaProvenance | null | undefined): MediaLibraryDetails["adapters"] {
	const parameters = provenance?.parameters
	if (!parameters || (!Array.isArray(parameters.adapters) && !parameters.style && !parameters.reid)) return null
	const adapters: NonNullable<MediaLibraryDetails["adapters"]> = []
	const seen = new Set<string>()
	for (const value of [
		...(Array.isArray(parameters.adapters) ? (parameters.adapters as unknown[]) : []),
		parameters.style,
		parameters.reid,
	]) {
		if (!value || typeof value !== "object" || Array.isArray(value)) continue
		const item = value as Record<string, unknown>
		if (item.strength === 0) continue
		const id = typeof item.id === "string" && item.id ? item.id : undefined
		const filename = typeof item.filename === "string" && item.filename ? item.filename : undefined
		const name = typeof item.name === "string" && item.name ? item.name : (id ?? filename)
		if (!name) continue
		const strength = typeof item.strength === "number" && Number.isFinite(item.strength) ? item.strength : undefined
		const key = JSON.stringify([filename ?? id ?? name, strength])
		if (seen.has(key)) continue
		seen.add(key)
		adapters.push({
			name,
			...(id && { id }),
			...(filename && { filename }),
			...(strength === undefined ? {} : { strength }),
		})
	}
	return adapters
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
	return typeof value === "string" && mediaQuery<boolean>({ op: "safe-name", value })
}
export class MediaPublishedError extends Error {
	constructor(cause: unknown) {
		super("Media metadata was applied, but saving did not finish. Please retry.", { cause })
	}
}
/** Synchronous facade preserves caller mutation ordering; Go owns the records. */
export class MediaCatalog {
	private watcher?: FSWatcher
	private dirty = false
	constructor(readonly directory: string) {}
	private query<T>(op: string, fields: Record<string, unknown> = {}): T {
		try {
			this.flushWatch()
			return mediaQuery({ op, directory: this.directory, now: Date.now(), ...fields })
		} catch (error) {
			if ((error as { published?: boolean }).published) throw new MediaPublishedError(error)
			throw error
		}
	}
	get(id: string): MediaRecord | null {
		return this.query("get", { id })
	}
	private flushWatch(): void {
		if (!this.dirty) return
		mediaQuery({ op: "invalidate", directory: this.directory })
		this.dirty = false
	}
	/** Cache hints are local; a durable publication must not depend on worker I/O. */
	invalidate(): void {
		this.dirty = true
	}
	observe(): void {
		this.flushWatch()
		if (!this.watcher) {
			try {
				this.watcher = watch(this.directory, (_event, name) => {
					if (!name || name.endsWith(".meta.json")) this.dirty = true
				})
				this.watcher.unref()
				this.watcher.on("error", () => {
					this.watcher?.close()
					this.watcher = undefined
					this.dirty = true
				})
			} catch {
				/* Go's periodic reconciliation covers unavailable watches. */
			}
		}
	}
	update(id: string, patch: object): MediaRecord | null {
		return this.query("update", { id, patch })
	}
	close(): void {
		this.watcher?.close()
		this.watcher = undefined
		this.query("close")
	}
}
