import { constants, closeSync, existsSync, lstatSync, openSync, readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { createHash } from "node:crypto"
import { assertRealDirectory, writeAtomicFile } from "../files/atomic.ts"
import { parseChatMetadata, parseMarkdownChat, serializeMarkdownChat, type MarkdownChat } from "./markdown.ts"

export function documentPath(directory: string, id: string): string {
	if (!/^[a-zA-Z0-9_-]{1,180}$/.test(id)) throw new Error("Invalid conversation ID")
	return join(directory, `${id}.md`)
}

const cache = new Map<string, { fingerprint: string; chat: MarkdownChat }>()
type DocumentIndex = Pick<MarkdownChat, "metadata" | "state">
const indexes = new Map<string, { fingerprint: string; value: DocumentIndex }>()
const indexErrors = new Map<string, string>()
const observed = new WeakMap<MarkdownChat, string>()
export function observeDocument(chat: MarkdownChat, fingerprint: string): MarkdownChat {
	observed.set(chat, fingerprint)
	return chat
}
export function inheritDocumentRevision(source: MarkdownChat, target: MarkdownChat): void {
	const revision = observed.get(source)
	if (revision !== undefined) observed.set(target, revision)
}
const fingerprint = (path: string) => {
	const stat = lstatSync(path, { bigint: true })
	if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Chat files must be regular files")
	return `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
}

/** Internal immutable view. Mutations must use readDocument/updateDocument. */
export function documentSnapshot(directory: string, id: string): MarkdownChat | null {
	assertRealDirectory(directory)
	const path = documentPath(directory, id)
	if (!existsSync(path)) return null
	const revision = fingerprint(path)
	const saved = cache.get(path)
	if (saved?.fingerprint === revision) return saved.chat
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
	try {
		const chat = parseMarkdownChat(readFileSync(fd, "utf8"))
		if (chat.metadata.id !== id) throw new Error("Conversation ID does not match its filename")
		cache.delete(path)
		cache.set(path, { fingerprint: revision, chat })
		if (cache.size > 8) cache.delete(cache.keys().next().value!)
		return chat
	} finally {
		closeSync(fd)
	}
}

export function readDocument(directory: string, id: string): MarkdownChat | null {
	const chat = documentSnapshot(directory, id)
	return chat ? observeDocument(structuredClone(chat), fingerprint(documentPath(directory, id))) : null
}

/** Revision comparisons protect snapshots read before another writer or manual edit. */
export function writeDocument(
	directory: string,
	chat: MarkdownChat,
	createOnly = false,
	expectedSha256?: string,
): void {
	const path = documentPath(directory, chat.metadata.id)
	let original: string | undefined
	if (expectedSha256) {
		fingerprint(path)
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
		try {
			original = readFileSync(fd, "utf8")
		} finally {
			closeSync(fd)
		}
		if (createHash("sha256").update(original).digest("hex") !== expectedSha256)
			throw new Error("Conversation changed before editing")
	}
	let previous: Pick<MarkdownChat, "metadata"> | null
	try {
		previous = documentSnapshot(directory, chat.metadata.id)
	} catch (error) {
		if (original === undefined) throw error
		previous = { metadata: parseChatMetadata(original) }
		if (previous.metadata.id !== chat.metadata.id)
			throw new Error("Conversation identity mismatch", { cause: error })
	}
	if (createOnly && previous) throw new Error("Conversation already exists")
	if (!previous && !createOnly && chat.metadata.revision !== undefined)
		throw new Error("Conversation was deleted; a stale snapshot cannot restore it")
	if (previous && (previous.metadata.revision ?? 0) !== (chat.metadata.revision ?? 0))
		throw new Error("Conversation changed concurrently; read it again before editing")
	if (previous && observed.has(chat) && observed.get(chat) !== fingerprint(path))
		throw new Error("Conversation changed concurrently; read it again before editing")
	const next = structuredClone(chat)
	next.metadata.revision = (previous?.metadata.revision ?? 0) + 1
	const text = serializeMarkdownChat(next)
	parseMarkdownChat(text)
	writeAtomicFile(path, text, createOnly)
	chat.metadata.revision = next.metadata.revision
	observeDocument(chat, fingerprint(path))
}

/** Synchronous read-modify-publish is one transaction in Core's event loop. */
export function updateDocument(
	directory: string,
	id: string,
	operation: (chat: MarkdownChat) => void,
): MarkdownChat | null {
	const chat = readDocument(directory, id)
	if (!chat) return null
	operation(chat)
	if (chat.metadata.id !== id) throw new Error("Cannot change a conversation's ID")
	writeDocument(directory, chat)
	return chat
}

export function documents(directory: string): MarkdownChat[] {
	assertRealDirectory(directory)
	if (!existsSync(directory)) return []
	return readdirSync(directory)
		.filter((name) => name.endsWith(".md"))
		.sort()
		.map((name) => readDocument(directory, name.slice(0, -3))!)
}

/** Only changed files are parsed; polling retains no copies of message bodies. */
export function documentIndex(directory: string): DocumentIndex[] {
	assertRealDirectory(directory)
	if (!existsSync(directory)) return []
	return readdirSync(directory)
		.filter((name) => name.endsWith(".md"))
		.sort()
		.flatMap((name) => {
			const path = join(directory, name),
				revision = fingerprint(path)
			const saved = indexes.get(path)
			if (saved?.fingerprint === revision) return [saved.value]
			try {
				const chat = documentSnapshot(directory, name.slice(0, -3))!
				const value = structuredClone({ metadata: chat.metadata, ...(chat.state ? { state: chat.state } : {}) })
				indexes.set(path, { fingerprint: revision, value })
				indexErrors.delete(path)
				return [value]
			} catch {
				// FileChatStore.sessions exposes the repair error; never dispatch stale cached state.
				if (indexErrors.get(path) !== revision)
					console.warn(`Chat ${name} needs repair; its runtime state is unavailable`)
				indexErrors.set(path, revision)
				return []
			}
		})
}

export function readChatState<T>(
	directory: string,
	id: string,
	key: keyof NonNullable<MarkdownChat["state"]>,
): T | null {
	return structuredClone((documentSnapshot(directory, id)?.state?.[key] as T | undefined) ?? null)
}

export function saveChatState(
	directory: string,
	id: string,
	key: keyof NonNullable<MarkdownChat["state"]>,
	value: unknown,
): void {
	if (
		!updateDocument(directory, id, (chat) => {
			chat.state ??= {}
			if (value === undefined || value === null) delete chat.state[key]
			else (chat.state as Record<string, unknown>)[key] = value
		})
	)
		throw new Error(`Conversation ${id} not found`)
}
