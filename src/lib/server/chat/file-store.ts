import { isInternalSessionMetadata } from "./internal-sessions.ts"
import { cancelFollowUp, invalidateFollowUp } from "./follow-up-store.ts"
import { recordReplyChanges, removeReadState } from "./read-state.ts"
import { embeddingsPath, pruneMessageEmbeddings } from "./message-embeddings.ts"
import { recoverFileChats } from "./recovery.ts"
import { assertChatDirectory } from "./file-records.ts"
import { randomUUID } from "node:crypto"
import {
	constants,
	closeSync,
	existsSync,
	fsyncSync,
	lstatSync,
	linkSync,
	mkdirSync,
	openSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { compactRecordPath, invalidateCompactRecords, pruneCompactRecords } from "./compact-view.ts"
import { invalidateContextSnapshot, removeContextSnapshot } from "./context-snapshot.ts"
import { normalizeContent, type MessageRole } from "@clara/shared"
import { currentUserId, userDataDir } from "../core/users.ts"
import { publishSessionChange } from "../audio/session-changes.ts"
import {
	parseMarkdownChat,
	serializeMarkdownChat,
	type FileChatMessage,
	type FileChatMetadata,
	type MarkdownChat,
} from "./markdown.ts"

export function chatsDirectory(userId = currentUserId()): string {
	return join(userDataDir(userId), "chats")
}

/** Transport-facing records preserve the existing API shape, not a SQL interface. */
export interface FileSessionRecord {
	id: string
	name: string
	name_source: string
	created_at: number
	updated_at: number
	agent_id: string | null
	archived_at: number | null
	meta: string
	latest_message: string | null
	history_error?: string
}

export class ChatFileError extends Error {
	readonly status = 422
	readonly body: { message: string }
	constructor(id: string, cause: unknown) {
		super(`Conversation ${id}.md needs repair: ${cause instanceof Error ? cause.message : String(cause)}`)
		this.body = { message: this.message }
	}
}

export function fileSessionRecord(chat: MarkdownChat): FileSessionRecord {
	const latest = chat.messages.findLast((message) => message.state === "final" && message.kind !== "summary")
	return {
		...chat.metadata,
		meta: JSON.stringify(chat.metadata.meta),
		latest_message: latest ? JSON.stringify(latest.content) : null,
	}
}

/** All mutations are synchronous: no await can interleave two read-modify-write operations. */
export class FileChatStore {
	readonly directory: string
	readonly userId: string
	private readonly liveEnabled: boolean
	private readonly cache = new Map<string, { fingerprint: string; chat: MarkdownChat }>()
	private readonly summaries = new Map<string, { fingerprint: string; session: FileSessionRecord }>()
	private readonly failures = new Map<string, { fingerprint: string; error: ChatFileError }>()

	constructor(directory = chatsDirectory(), userId = currentUserId(), liveEnabled = true) {
		this.directory = directory
		this.userId = userId
		this.liveEnabled = liveEnabled
	}

	private root(create = false): boolean {
		assertChatDirectory(this.directory)
		if (!existsSync(this.directory)) {
			if (!create) return false
			mkdirSync(this.directory, { recursive: true, mode: 0o700 })
		}
		const stat = lstatSync(this.directory)
		if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Chats directory must be a real directory")
		return true
	}

	path(id: string): string {
		if (!/^[a-zA-Z0-9_-]{1,180}$/.test(id)) throw new Error("Invalid conversation ID")
		return join(this.directory, `${id}.md`)
	}

	read(id: string): MarkdownChat | null {
		const chat = this.readCached(id)
		if (!chat) return null
		const snapshot = structuredClone(chat)
		const live = this.liveEnabled ? this.liveStore().readCached(id) : null
		if (live) {
			for (const message of live.messages) {
				const index = snapshot.messages.findIndex(
					(stored) => stored.id === message.id && stored.state === "streaming",
				)
				if (index >= 0) snapshot.messages[index] = structuredClone(message)
			}
		}
		if (this.failures.get(id)?.fingerprint === "") this.failures.delete(id)
		return snapshot
	}

	/** Sync reads canonical state; live sidecars are never a source of finalized rows. */
	readArchive(id: string): MarkdownChat | null {
		const chat = this.readCached(id)
		return chat ? structuredClone(chat) : null
	}

	private readCached(id: string): MarkdownChat | null {
		const path = this.path(id)
		if (!this.root() || !existsSync(path)) return null
		const stat = lstatSync(path, { bigint: true })
		if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Chat files must be regular files")
		const fingerprint = `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
		const failed = this.failures.get(id)
		if (failed?.fingerprint === fingerprint) throw failed.error
		const cached = this.cache.get(id)
		if (cached?.fingerprint === fingerprint) return cached.chat
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
		try {
			const chat = parseMarkdownChat(readFileSync(fd, "utf8"))
			if (chat.metadata.id !== id) throw new Error("Conversation ID does not match its filename")
			this.cache.delete(id)
			this.cache.set(id, { fingerprint, chat })
			this.summaries.set(id, { fingerprint, session: fileSessionRecord(chat) })
			this.failures.delete(id)
			// Only a small hot set is cached; the filesystem remains authoritative.
			if (this.cache.size > 4) this.cache.delete(this.cache.keys().next().value!)
			return chat
		} catch (cause) {
			const error = new ChatFileError(id, cause)
			this.failures.set(id, { fingerprint, error })
			throw error
		} finally {
			closeSync(fd)
		}
	}

	/** File fingerprints let metadata polling and sync revisit only changed transcripts. */
	archiveEntries(): { id: string; fingerprint: string }[] {
		if (!this.root()) return []
		const entries = readdirSync(this.directory)
			.filter((name) => name.endsWith(".md"))
			.sort()
			.map((name) => {
				const id = name.slice(0, -3)
				const stat = lstatSync(join(this.directory, name), { bigint: true })
				return { id, fingerprint: `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}` }
			})
		const ids = new Set(entries.map((entry) => entry.id))
		for (const map of [this.cache, this.summaries, this.failures])
			for (const id of map.keys()) if (!ids.has(id)) map.delete(id)
		return entries
	}

	list(options: { strict?: boolean } = {}): MarkdownChat[] {
		const chats: MarkdownChat[] = []
		for (const { id } of this.archiveEntries()) {
			try {
				const chat = this.read(id)
				if (chat) {
					chats.push(chat)
					this.failures.delete(id)
				}
			} catch (cause) {
				if (options.strict) throw cause
				const error = cause instanceof ChatFileError ? cause : new ChatFileError(id, cause)
				// A bad live sidecar must not poison the unchanged canonical archive's read cache.
				if (!this.failures.has(id)) this.failures.set(id, { fingerprint: "", error })
			}
		}
		return chats
	}

	/** Damaged files stay visible in listings without blocking other conversations. */
	sessions(): FileSessionRecord[] {
		return this.archiveEntries().map(({ id, fingerprint }) => {
			try {
				return this.session(id)!
			} catch (cause) {
				const error = cause instanceof ChatFileError ? cause : new ChatFileError(id, cause)
				this.failures.set(id, { fingerprint, error })
				return {
					...(this.summaries.get(id)?.session ?? {
						id,
						name: "Conversation needs repair",
						name_source: "manual",
						created_at: 0,
						updated_at: 0,
						agent_id: null,
						archived_at: null,
						meta: "{}",
					}),
					latest_message: null,
					history_error: error.message,
				}
			}
		})
	}

	hasUnreadableChats(): boolean {
		return this.failures.size > 0
	}

	/** Atomic replacement leaves the old transcript intact if serialization or writing fails. */
	write(chat: MarkdownChat, createOnly = false): void {
		delete chat.metadata.meta.related_memories
		const content = serializeMarkdownChat(chat)
		parseMarkdownChat(content)
		let previousMessages: FileChatMessage[] | undefined
		try {
			previousMessages = this.liveEnabled ? (this.readCached(chat.metadata.id)?.messages ?? []) : []
		} catch {
			/* Explicit archive repair must work even when the previous file is unreadable. */
		}
		if (this.liveEnabled) invalidateFollowUp(this.directory, chat, previousMessages)
		this.writeAtomic(this.path(chat.metadata.id), content, createOnly)
		try {
			pruneMessageEmbeddings(this.directory, chat)
		} catch {
			console.warn("Could not prune derived message embeddings; source hashes exclude stale entries")
		}
		this.cache.delete(chat.metadata.id)
		this.summaries.delete(chat.metadata.id)
		this.failures.delete(chat.metadata.id)
		if (this.liveEnabled) {
			// Derived copies must not retain deleted or edited conversation content.
			try {
				if (previousMessages)
					invalidateContextSnapshot(this.directory, chat.metadata.id, previousMessages, chat.messages)
				else removeContextSnapshot(this.directory, chat.metadata.id)
			} catch {
				console.warn("Could not clean saved model context")
			}
			try {
				if (previousMessages)
					invalidateCompactRecords(this.directory, chat.metadata.id, previousMessages, chat.messages)
				else pruneCompactRecords(this.directory, chat.metadata.id, chat.messages)
			} catch {
				console.warn("Could not clean derived chat view; stale records are excluded by source hash")
			}
			try {
				if (!isInternalSessionMetadata(JSON.stringify(chat.metadata.meta)))
					recordReplyChanges(
						this.directory,
						chat.metadata.id,
						previousMessages ?? [],
						chat.messages,
						this.userId,
					)
			} catch {
				console.warn("Could not update chat read state; conversation output was saved")
			}
			const finalized = new Set(
				previousMessages?.filter((message) => message.state === "final").map((message) => message.id),
			)
			if (
				chat.messages.some(
					(message) => message.state === "final" && message.kind !== "summary" && !finalized.has(message.id),
				)
			)
				publishMessageFinalized(this, chat.metadata.id)
			publishSessionChange()
		}
	}

	private writeAtomic(path: string, content: string, createOnly = false): void {
		this.root(true)
		if (existsSync(path)) {
			if (createOnly) throw new Error("Conversation already exists")
			if (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink())
				throw new Error("Chat files must be regular files")
		}
		const temporary = join(this.directory, `.${randomUUID()}.tmp`)
		const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
		try {
			writeFileSync(fd, content, "utf8")
			fsyncSync(fd)
		} catch (error) {
			rmSync(temporary, { force: true })
			throw error
		} finally {
			closeSync(fd)
		}
		try {
			if (createOnly) {
				linkSync(temporary, path)
				rmSync(temporary)
			} else renameSync(temporary, path)
			const directoryFd = openSync(this.directory, constants.O_RDONLY | constants.O_DIRECTORY)
			try {
				fsyncSync(directoryFd)
			} finally {
				closeSync(directoryFd)
			}
		} catch (error) {
			rmSync(temporary, { force: true })
			throw error
		}
	}

	session(id: string): FileSessionRecord | null {
		const path = this.path(id)
		if (!this.root() || !existsSync(path)) return null
		const stat = lstatSync(path, { bigint: true })
		if (!stat.isFile() || stat.isSymbolicLink()) throw new ChatFileError(id, "Chat files must be regular files")
		const fingerprint = `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
		const cached = this.summaries.get(id)
		if (cached?.fingerprint === fingerprint) return structuredClone(cached.session)
		const chat = this.readCached(id)
		return chat ? fileSessionRecord(chat) : null
	}

	private liveStore(): FileChatStore {
		return new FileChatStore(join(this.directory, ".live"), this.userId, false)
	}

	/** A private counter preserves numeric API IDs across restarts; Core serializes allocations. */
	nextMessageId(): number {
		this.root(true)
		const path = join(this.directory, ".message-sequence")
		const previous = this.messageSequence()
		const next = previous + 1
		if (!Number.isSafeInteger(next)) throw new Error("Message sequence exhausted")
		this.writeAtomic(path, `${next}\n`)
		return next
	}

	/** Deleted message IDs must not be reused by historical receipts or references. */
	seedMessageSequence(highWater: number): void {
		if (!Number.isSafeInteger(highWater) || highWater < 0) throw new Error("Invalid legacy message sequence")
		this.root(true)
		const path = join(this.directory, ".message-sequence")
		const previous = this.messageSequence()
		if (previous >= highWater && existsSync(path)) return
		this.writeAtomic(path, `${Math.max(previous, highWater)}\n`)
	}

	private messageSequence(): number {
		const path = join(this.directory, ".message-sequence")
		if (existsSync(path)) {
			if (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink())
				throw new Error("Message sequence must be a regular file")
			const previous = Number(readFileSync(path, "utf8").trim())
			if (!Number.isSafeInteger(previous) || previous < 0) throw new Error("Invalid message sequence")
			return previous
		}
		let previous = 0
		for (const chat of this.list()) for (const message of chat.messages) previous = Math.max(previous, message.id)
		return previous
	}

	messages(
		sessionId: string,
		options: { includeStreaming?: boolean; includeSummaries?: boolean } = {},
	): FileChatMessage[] {
		return (
			this.read(sessionId)?.messages.filter(
				(message) =>
					(options.includeStreaming === true || message.state === "final") &&
					(options.includeSummaries === true || message.kind !== "summary"),
			) ?? []
		)
	}

	appendMessage(
		sessionId: string,
		role: MessageRole,
		content: unknown,
		options: { now?: number; state?: FileChatMessage["state"]; requestId?: string } = {},
	): FileChatMessage | null {
		const chat = this.read(sessionId)
		if (!chat) return null
		if (options.requestId) {
			const existing = chat.messages.find((message) => message.request_id === options.requestId)
			if (existing) {
				if (
					existing.role !== role ||
					JSON.stringify(normalizeContent(existing.content)) !== JSON.stringify(normalizeContent(content))
				)
					throw new Error("Request receipt was reused for different message content")
				return existing
			}
		}
		const now = options.now ?? Date.now()
		const state = options.state ?? "final"
		const message: FileChatMessage = {
			id: this.nextMessageId(),
			session_id: sessionId,
			role,
			content: normalizeContent(content),
			created_at: now,
			state,
			kind: "raw",
			finalized_at: state === "final" ? now : null,
			...(options.requestId ? { request_id: options.requestId } : {}),
		}
		chat.messages.push(message)
		chat.metadata.updated_at = now
		this.write(chat)
		if (state === "streaming" && this.liveEnabled)
			this.liveStore().write({ metadata: { ...chat.metadata, meta: {} }, messages: [message] })
		return message
	}

	updateMessage(
		sessionId: string,
		id: number,
		operation: (message: FileChatMessage) => void,
		now = Date.now(),
	): FileChatMessage | null {
		const liveStore = this.liveEnabled ? this.liveStore() : null
		const live = liveStore?.read(sessionId)
		const streaming = live?.messages.find((message) => message.id === id)
		const canonical = this.readCached(sessionId)?.messages.find((message) => message.id === id)
		if (live && streaming && liveStore && canonical?.state === "streaming") {
			operation(streaming)
			if (streaming.id !== id || streaming.session_id !== sessionId)
				throw new Error("Cannot change a message's identity")
			if (streaming.state === "streaming") {
				liveStore.write(live)
				return streaming
			}
			// Publish completed output into the archive once, rather than rewriting a large archive per chunk.
			const archive = this.read(sessionId)
			if (!archive) return null
			const index = archive.messages.findIndex((message) => message.id === id)
			if (index < 0) return null
			archive.messages[index] = streaming
			archive.metadata.updated_at = now
			this.write(archive)
			liveStore.delete(sessionId)
			return streaming
		}
		const chat = this.read(sessionId)
		const message = chat?.messages.find((message) => message.id === id)
		if (!chat || !message) return null
		operation(message)
		if (message.id !== id || message.session_id !== sessionId) throw new Error("Cannot change a message's identity")
		chat.metadata.updated_at = now
		this.write(chat)
		return message
	}

	deleteMessage(sessionId: string, id: number, now = Date.now()): boolean {
		const chat = this.read(sessionId)
		if (!chat?.messages.some((message) => message.id === id)) return false
		chat.messages = chat.messages.filter((message) => message.id !== id)
		chat.metadata.updated_at = now
		this.write(chat)
		if (this.liveEnabled) {
			const live = this.liveStore()
			if (live.read(sessionId)?.messages.some((message) => message.id === id)) live.delete(sessionId)
		}
		return true
	}

	create(metadata: FileChatMetadata): MarkdownChat {
		const chat = { metadata, messages: [] }
		this.write(chat, true)
		return chat
	}

	update(id: string, operation: (chat: MarkdownChat) => void): MarkdownChat | null {
		const chat = this.read(id)
		if (!chat) return null
		operation(chat)
		if (chat.metadata.id !== id) throw new Error("Cannot change a conversation's ID")
		this.write(chat)
		return chat
	}

	delete(id: string): boolean {
		if (!this.read(id)) return false
		if (this.liveEnabled) cancelFollowUp(this.directory, id)
		rmSync(this.path(id))
		const compactDirectory = compactRecordPath(this.directory, id)
		assertChatDirectory(compactDirectory)
		rmSync(compactDirectory, { recursive: true, force: true })
		rmSync(embeddingsPath(this.directory, id), { force: true })
		removeContextSnapshot(this.directory, id)
		this.cache.delete(id)
		this.summaries.delete(id)
		this.failures.delete(id)
		if (this.liveEnabled) {
			removeReadState(this.directory, id)
			this.liveStore().delete(id)
			publishSessionChange()
		}
		return true
	}

	/** Cheap canonical revision for discovery, including edits made outside the app. */
	historyRevision(id: string): string | null {
		const path = this.path(id)
		if (!this.root() || !existsSync(path)) return null
		const stat = lstatSync(path, { bigint: true })
		if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Chat files must be regular files")
		return `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
	}

	findMessage(id: number): { chat: MarkdownChat; message: FileChatMessage } | null {
		for (const chat of this.list()) {
			const message = chat.messages.find((message) => message.id === id)
			if (message) return { chat, message }
		}
		return null
	}
}

const messageListeners = new Set<(store: FileChatStore, id: string) => void>()
/** One notification when a canonical write adds a finalized message or finalizes streaming output. */
export function onChatMessageFinalized(listener: (store: FileChatStore, id: string) => void): () => void {
	messageListeners.add(listener)
	return () => {
		messageListeners.delete(listener)
	}
}
function publishMessageFinalized(store: FileChatStore, id: string): void {
	for (const listener of messageListeners) {
		try {
			listener(store, id)
		} catch {
			console.warn("Chat compaction scheduling deferred")
		}
	}
}

const stores = new Map<string, FileChatStore>()
export function chatStore(userId = currentUserId()): FileChatStore {
	const directory = chatsDirectory(userId)
	let store = stores.get(directory)
	if (!store) {
		store = new FileChatStore(directory, userId)
		stores.set(directory, store)
		try {
			recoverFileChats(store)
		} catch (error) {
			stores.delete(directory)
			throw error
		}
	}
	return store
}
