import { createHash } from "node:crypto"
import { join } from "node:path"
import { embedTextBatch, embeddingConfigFromSettings, type EmbeddingConfig } from "../embeddings.ts"
import { recallSource, recallText } from "./related-memories.ts"
import type { FileChatMessage, MarkdownChat } from "./markdown"
import type { Settings } from "@clara/shared"

// Model/config fingerprint, exact visible-text hash, little-endian float32 vectors.
type Entry = [string, string, string[]]
type Cache = Record<string, Entry>
const active = new Map<string, Promise<unknown>>()
const caches = new Map<string, Cache>()
const cacheKey = (directory: string, sessionId: string) => join(directory, sessionId)
export function clearMessageEmbeddings(directory: string, sessionId: string): void {
	caches.delete(cacheKey(directory, sessionId))
}
/** The canonical owner identifies edited/removed rows; retained vectors remain reusable. */
export function invalidateMessageEmbeddings(directory: string, sessionId: string, ids: number[]): void {
	const key = cacheKey(directory, sessionId),
		cache = caches.get(key)
	if (!cache) return
	for (const id of ids) delete cache[id]
	if (!Object.keys(cache).length) caches.delete(key)
}
export function messageChunks(text: string): string[] {
	const chars = Array.from(text),
		result: string[] = []
	for (let start = 0; start < chars.length;) {
		let end = Math.min(start + 2000, chars.length)
		if (end < chars.length) {
			const paragraph = chars.slice(start, end).join("").lastIndexOf("\n\n")
			if (paragraph > 1000) end = start + Array.from(chars.slice(start, end).join("").slice(0, paragraph)).length
		}
		result.push(chars.slice(start, end).join(""))
		if (end === chars.length) break
		start = Math.max(start + 1, end - 200)
	}
	return result
}
export async function embedMessageChunks(
	chunks: string[],
	config: EmbeddingConfig,
	embedder?: MessageEmbedder,
): Promise<number[][]> {
	const vectors: number[][] = []
	for (let i = 0; i < chunks.length; i += 16) {
		config.signal?.throwIfAborted()
		vectors.push(...(await embedTextBatch(chunks.slice(i, i + 16), config, embedder)))
	}
	return vectors
}
export function encodeMessageVectors(vectors: number[][], dims: number): string[] {
	return vectors.map((vector) => {
		if (vector.length !== dims || vector.some((n) => !Number.isFinite(n)) || !vector.some((n) => n !== 0))
			throw new Error("Invalid message embedding")
		const b = Buffer.alloc(dims * 4)
		vector.forEach((n, i) => b.writeFloatLE(n, i * 4))
		return b.toString("base64")
	})
}
function valid(entry: unknown, model: string, source: string, count: number, dims: number): entry is Entry {
	if (
		!Array.isArray(entry) ||
		entry[0] !== model ||
		entry[1] !== source ||
		!Array.isArray(entry[2]) ||
		entry[2].length !== count
	)
		return false
	return entry[2].every((v: unknown) => {
		if (typeof v !== "string") return false
		const b = Buffer.from(v, "base64")
		if (b.length !== dims * 4 || b.toString("base64") !== v) return false
		let norm = 0
		for (let i = 0; i < b.length; i += 4) {
			const n = b.readFloatLE(i)
			if (!Number.isFinite(n)) return false
			norm += n * n
		}
		return norm > 0 && Number.isFinite(norm)
	})
}
export function pruneMessageEmbeddings(directory: string, chat: MarkdownChat): void {
	const path = cacheKey(directory, chat.metadata.id),
		cache = caches.get(path) ?? {}
	const sources = new Map(
		chat.messages.filter((m) => m.state === "final").map((m) => [String(m.id), recallSource(m)]),
	)
	let changed = false
	for (const [id, entry] of Object.entries(cache))
		if (!Array.isArray(entry) || sources.get(id) !== entry[1]) {
			delete cache[id]
			changed = true
		}
	if (changed) {
		if (Object.keys(cache).length) caches.set(path, cache)
		else caches.delete(path)
	}
}
export type MessageEmbedder = (texts: string[], config: EmbeddingConfig) => Promise<number[][]>
export async function cachedMessageEmbeddings(
	directory: string,
	sessionId: string,
	messages: FileChatMessage[],
	settings: Settings,
	current: () => MarkdownChat | null,
	signal?: AbortSignal,
	embedder?: MessageEmbedder,
): Promise<Map<number, string[]>> {
	const path = cacheKey(directory, sessionId),
		previous = active.get(path) ?? Promise.resolve()
	const work = previous
		.catch(() => undefined)
		.then(async () => {
			signal?.throwIfAborted()
			const config = embeddingConfigFromSettings(settings),
				dims = config.dimensions ?? 768
			const model =
				config.model +
				":" +
				createHash("sha256")
					.update(JSON.stringify([config.baseUrl, dims, "paragraphs-2000-overlap200-v1"]))
					.digest("hex")
			const cache = caches.get(path) ?? {},
				result = new Map<number, string[]>()
			let changed = false
			try {
				for (const message of messages) {
					signal?.throwIfAborted()
					const text = recallText(message),
						source = recallSource(message),
						chunks = messageChunks(text)
					if (!chunks.length) continue
					const entry = cache[message.id]
					if (valid(entry, model, source, chunks.length, dims)) {
						result.set(message.id, entry[2])
						continue
					}
					const vectors = await embedMessageChunks(chunks, { ...config, signal }, embedder)
					signal?.throwIfAborted()
					const encoded = encodeMessageVectors(vectors, dims)
					cache[message.id] = [model, source, encoded]
					changed = true
					result.set(message.id, encoded)
				}
			} finally {
				// Re-check after inference: edits/deletions cannot publish obsolete derived data.
				const latest = current()
				if (!latest) caches.delete(path)
				else {
					const sources = new Map(
						latest.messages.filter((m) => m.state === "final").map((m) => [String(m.id), recallSource(m)]),
					)
					for (const [id, entry] of Object.entries(cache))
						if (sources.get(id) !== entry?.[1]) {
							delete cache[id]
							changed = true
						}
					if (changed) caches.set(path, cache)
				}
			}
			return result
		})
	active.set(path, work)
	try {
		return await work
	} finally {
		if (active.get(path) === work) active.delete(path)
	}
}
