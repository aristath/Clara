import { readdir } from "node:fs/promises"
import { join, relative } from "node:path"
import { homedir } from "node:os"

export const OVERLAY_DIR = join(homedir(), ".clara")

interface FileEntry {
	relPath: string
	fullPath: string
	source: "core" | "overlay"
}
type NamedRecord = Record<string, unknown> & { name: string }

interface CacheEntry {
	timestamp: number
	promise: Promise<FileEntry[]>
}

const FILE_LIST_CACHE = new Map<string, CacheEntry>()
const FILE_LIST_CACHE_TTL = 5_000 // 5 seconds

function isNamedRecord(value: unknown): value is NamedRecord {
	return (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		typeof (value as { name?: unknown }).name === "string"
	)
}

export function getCachedMergeFileLists(coreDir: string, overlayDir: string, ext?: string): Promise<FileEntry[]> {
	const key = `${coreDir}|${overlayDir}|${ext ?? ""}`
	const entry = FILE_LIST_CACHE.get(key)
	if (entry && Date.now() - entry.timestamp < FILE_LIST_CACHE_TTL) {
		return entry.promise
	}
	const promise = mergeFileLists(coreDir, overlayDir, ext)
	// Cache the in-flight promise immediately so concurrent callers share it.
	// On rejection, evict so the next caller retries instead of getting a stale failure.
	const cacheEntry: CacheEntry = { timestamp: Date.now(), promise }
	FILE_LIST_CACHE.set(key, cacheEntry)
	promise.catch(() => {
		if (FILE_LIST_CACHE.get(key) === cacheEntry) FILE_LIST_CACHE.delete(key)
	})
	return promise
}

export function invalidateFileCache(): void {
	FILE_LIST_CACHE.clear()
}

/**
 * Merge two objects recursively. Arrays are replaced by default,
 * except `mcpServers` which is merged by `name` field.
 */
export function deepMerge(base: Record<string, unknown>, override: Record<string, unknown>): Record<string, unknown> {
	const result = { ...base }
	for (const key of Object.keys(override)) {
		const overrideVal = override[key]
		const baseVal = result[key]
		if (overrideVal === undefined) continue

		// Special case: mcpServers — merge by name
		if (key === "mcpServers" && Array.isArray(overrideVal) && Array.isArray(baseVal)) {
			const merged: unknown[] = [...(baseVal as unknown[])]
			for (const server of overrideVal as unknown[]) {
				if (!isNamedRecord(server)) continue
				const idx = merged.findIndex((item) => isNamedRecord(item) && item.name === server.name)
				if (idx >= 0) {
					merged[idx] = { ...(merged[idx] as NamedRecord), ...server }
				} else {
					merged.push(server)
				}
			}
			result[key] = merged
			continue
		}

		// Deep merge objects
		if (
			typeof overrideVal === "object" &&
			overrideVal !== null &&
			!Array.isArray(overrideVal) &&
			typeof baseVal === "object" &&
			baseVal !== null &&
			!Array.isArray(baseVal)
		) {
			result[key] = deepMerge(baseVal as Record<string, unknown>, overrideVal as Record<string, unknown>)
		} else {
			// Everything else: override replaces
			result[key] = overrideVal
		}
	}
	return result
}

/**
 * Collect files from core and overlay directories.
 * Overlay wins on same relative path.
 * Returns `{ relPath, fullPath, source }` entries sorted by relPath.
 */
export async function mergeFileLists(
	coreDir: string,
	overlayDir: string,
	ext?: string,
): Promise<{ relPath: string; fullPath: string; source: "core" | "overlay" }[]> {
	const coreFiles = await collectFiles(coreDir, ext, "core")
	const overlayFiles = await collectFiles(overlayDir, ext, "overlay")

	// Build a map: relPath → overlay entry (wins)
	const map = new Map<string, { relPath: string; fullPath: string; source: "core" | "overlay" }>()

	for (const f of coreFiles) {
		map.set(f.relPath, f)
	}
	for (const f of overlayFiles) {
		map.set(f.relPath, f) // overlay overwrites core
	}

	return Array.from(map.values()).sort((a, b) => a.relPath.localeCompare(b.relPath))
}

async function collectFiles(
	dir: string,
	ext?: string,
	source: "core" | "overlay" = "overlay",
	rootDir?: string,
): Promise<{ relPath: string; fullPath: string; source: "core" | "overlay" }[]> {
	const root = rootDir ?? dir
	try {
		const entries = await readdir(dir, { withFileTypes: true })
		const results: { relPath: string; fullPath: string; source: "core" | "overlay" }[] = []

		for (const entry of entries) {
			if (entry.isDirectory()) {
				const subDir = join(dir, entry.name)
				const subResults = await collectFiles(subDir, ext, source, root)
				results.push(...subResults)
			} else if (entry.isFile()) {
				if (ext && !entry.name.endsWith(ext)) continue
				const fullPath = join(dir, entry.name)
				const relPath = relative(root, fullPath)
				results.push({ relPath, fullPath, source })
			}
		}

		return results
	} catch (err) {
		if (isMissingPathError(err)) return []
		throw err
	}
}

function isMissingPathError(err: unknown): boolean {
	return typeof err === "object" && err !== null && "code" in err && (err as { code?: unknown }).code === "ENOENT"
}
