import { watch, type FSWatcher } from "node:fs"
import { mediaQuery } from "./media-engine"
import type { MediaLibraryDetails } from "../../../../apps/clara-ui/src/browser/index.js"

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
	return mediaQuery({ op: "requested-prompt", provenance })
}

export function recordedMediaAdapters(provenance: MediaProvenance | null | undefined): MediaLibraryDetails["adapters"] {
	return mediaQuery({ op: "recorded-adapters", provenance })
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
