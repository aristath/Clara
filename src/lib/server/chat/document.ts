import { conversationQuery } from "./conversation-engine.ts"
import { documentChanges, applyDocumentChanges, type DocumentChange } from "./document-changes.ts"
import type { FileChatMetadata, MarkdownChat } from "./markdown.ts"

export class ChatFileError extends Error {
	readonly status = 422
	readonly body: { message: string }
	constructor(id: string, cause: unknown) {
		super(`Conversation ${id}.md needs repair: ${cause instanceof Error ? cause.message : String(cause)}`)
		this.body = { message: this.message }
	}
}

export function documentPath(directory: string, id: string): string {
	return conversationQuery({ op: "path", directory, id })
}
export function confirmDocumentPublication(directory: string, id: string): void {
	conversationQuery({ op: "confirm-publication", directory, id })
}
export function documentFiles(directory: string): { id: string; path: string }[] {
	return conversationQuery<{ id: string; path: string }[]>({ op: "files", directory }).sort((a, b) =>
		a.id.localeCompare(b.id),
	)
}
export function placeDocument(directory: string, metadata: FileChatMetadata): void {
	const source = documentPath(directory, metadata.id)
	conversationQuery({ op: "place", directory, metadata })
	if (source !== documentPath(directory, metadata.id)) {
		cache.delete(source)
		indexes.delete(source)
		indexErrors.delete(source)
	}
}

const cache = new Map<string, { fingerprint: string; chat: MarkdownChat }>()
type DocumentIndex = Pick<MarkdownChat, "metadata" | "state">
const indexes = new Map<string, { fingerprint: string; value: DocumentIndex }>()
const indexErrors = new Map<string, string>()
const observed = new WeakMap<MarkdownChat, { fingerprint: string; source: MarkdownChat }>()
export function observeDocument(
	chat: MarkdownChat,
	fingerprint: string,
	source: MarkdownChat = structuredClone(chat),
): MarkdownChat {
	observed.set(chat, { fingerprint, source })
	return chat
}
export function inheritDocumentRevision(source: MarkdownChat, target: MarkdownChat): void {
	const revision = observed.get(source)
	if (revision !== undefined) observed.set(target, revision)
}

export function documentRevision(directory: string, id: string): string | null {
	return conversationQuery({ op: "fingerprint", directory, id })
}
export function documentSnapshot(directory: string, id: string): MarkdownChat | null {
	const path = documentPath(directory, id)
	const revision = documentRevision(directory, id)
	if (revision === null) return null
	const saved = cache.get(path)
	if (saved?.fingerprint === revision) return saved.chat
	const row = conversationQuery<{ chat: MarkdownChat; fingerprint: string } | null>({ op: "read", directory, id })
	if (!row) return null
	cache.delete(path)
	cache.set(path, { fingerprint: row.fingerprint, chat: row.chat })
	if (cache.size > 8) cache.delete(cache.keys().next().value!)
	return row.chat
}
export function readDocument(directory: string, id: string): MarkdownChat | null {
	const chat = documentSnapshot(directory, id)
	return chat ? observeDocument(structuredClone(chat), documentRevision(directory, id)!, chat) : null
}
export function writeDocument(
	directory: string,
	chat: MarkdownChat,
	createOnly = false,
	expectedSha256?: string,
	updateReadState = false,
	mutationPolicy = false,
): MarkdownChat {
	const source = documentPath(directory, chat.metadata.id)
	const input = JSON.parse(JSON.stringify(chat)) as MarkdownChat
	const saved = observed.get(chat)
	const request = {
		op: "write",
		directory,
		create: createOnly,
		expectedSha256,
		observed: saved?.fingerprint,
		updateReadState,
		mutationPolicy,
	}
	interface WriteResult {
		revision: number
		fingerprint: string
		canonical: DocumentChange[]
		needDocument?: boolean
	}
	let result = conversationQuery<WriteResult>({
		...request,
		...(saved && !createOnly
			? {
					id: chat.metadata.id,
					changes: documentChanges(saved.source, input),
					hasRevision: Object.hasOwn(input.metadata, "revision"),
					revision: input.metadata.revision,
				}
			: { chat: input }),
	})
	if (result.needDocument) result = conversationQuery<WriteResult>({ ...request, chat: input })
	chat.metadata.revision = result.revision
	input.metadata.revision = result.revision
	const canonical = applyDocumentChanges(input, result.canonical)
	const path = documentPath(directory, chat.metadata.id)
	if (source !== path) {
		cache.delete(source)
		indexes.delete(source)
		indexErrors.delete(source)
	}
	cache.delete(path)
	cache.set(path, { fingerprint: result.fingerprint, chat: canonical })
	if (cache.size > 8) cache.delete(cache.keys().next().value!)
	observeDocument(chat, result.fingerprint, canonical)
	return canonical
}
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
	return documentFiles(directory).map(({ id }) => readDocument(directory, id)!)
}
export function documentIndex(directory: string): DocumentIndex[] {
	return documentFiles(directory).flatMap(({ id, path }) => {
		const revision = documentRevision(directory, id)!
		const saved = indexes.get(path)
		if (saved?.fingerprint === revision) return [saved.value]
		try {
			const chat = documentSnapshot(directory, id)!
			const value = structuredClone({ metadata: chat.metadata, ...(chat.state ? { state: chat.state } : {}) })
			indexes.set(path, { fingerprint: revision, value })
			indexErrors.delete(path)
			return [value]
		} catch {
			if (indexErrors.get(path) !== revision)
				console.warn(`Chat ${id}.md needs repair; its runtime state is unavailable`)
			indexErrors.set(path, revision)
			return []
		}
	})
}
export function readChatState<T>(
	directory: string,
	sessionId: string,
	key: keyof NonNullable<MarkdownChat["state"]>,
): T | null {
	return structuredClone((documentSnapshot(directory, sessionId)?.state?.[key] as T | undefined) ?? null)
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
