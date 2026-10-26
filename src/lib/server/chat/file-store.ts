import { isInternalSessionMetadata } from "./internal-sessions.ts"
import { invalidateFollowUp } from "./follow-up-store.ts"
import { recordReplyChanges } from "./read-state.ts"
import { clearMessageEmbeddings, pruneMessageEmbeddings } from "./message-embeddings.ts"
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
import { compactSource } from "./compact-view.ts"
import { writeDocument, observeDocument, inheritDocumentRevision } from "./document.ts"
import { invalidateContextSnapshot, removeContextSnapshot } from "./context-snapshot.ts"
import { normalizeContent, type MessageRole } from "@clara/shared"
import { currentUserId, userDataDir } from "../core/users.ts"
import { publishSessionChange } from "../audio/session-changes.ts"
import {
	parseMarkdownChat,
	parseChatMetadata,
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
const liveMessages = new Map<string, Map<number, FileChatMessage>>()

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
		if (!chat || chat.metadata.meta.deleted) return null
		const snapshot = observeDocument(structuredClone(chat), this.historyRevision(id)!)
		const live = liveMessages.get(this.path(id))
		if (this.liveEnabled && live)
			for (const message of snapshot.messages) {
				const partial = live.get(message.id)
				if (partial && message.state === "streaming") message.content = structuredClone(partial.content)
			}
		if (this.failures.get(id)?.fingerprint === "") this.failures.delete(id)
		return snapshot
	}

	/** Sync reads canonical state; live sidecars are never a source of finalized rows. */
	readArchive(id: string): MarkdownChat | null {
		const chat = this.readCached(id)
		return chat && !chat.metadata.meta.deleted
			? observeDocument(structuredClone(chat), this.historyRevision(id)!)
			: null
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
		return this.archiveEntries()
			.map(({ id, fingerprint }) => {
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
			.filter((session): session is FileSessionRecord => session !== null)
	}

	hasUnreadableChats(): boolean {
		return this.failures.size > 0
	}

	/** Atomic replacement leaves the old transcript intact if serialization or writing fails. */
	write(chat: MarkdownChat, createOnly = false, expectedSha256?: string): void {
		delete chat.metadata.meta.related_memories
		let previousMessages: FileChatMessage[] | undefined
		try {
			previousMessages = this.liveEnabled ? (this.readCached(chat.metadata.id)?.messages ?? []) : []
		} catch {
			/* Explicit archive repair must work even when the previous file is unreadable. */
		}
		if (this.liveEnabled) invalidateFollowUp(this.directory, chat, previousMessages)
		const retained = new Set(chat.messages.map((message) => message.id))
		const removed = previousMessages?.filter((message) => !retained.has(message.id)) ?? []
		if (removed.some((message) => message.state === "final")) {
			delete chat.note
			if (chat.state) {
				delete chat.state.reader
				delete chat.state.checkpoints
				const cutoff = Math.min(...removed.map((message) => message.created_at))
				for (const [id, value] of Object.entries(chat.state.runs ?? {}))
					if ((value as { createdAt: number }).createdAt >= cutoff) delete chat.state.runs![id]
				for (const [id, value] of Object.entries(chat.state.results ?? {}))
					if (!retained.has((value as { messageId: number }).messageId)) delete chat.state.results![id]
			}
		}
		{
			for (const message of removed)
				for (const [id, stored] of Object.entries(message.actions ?? {})) {
					if (!["queued", "running", "pending"].includes(stored.meta.status as string)) continue
					const action = structuredClone(stored)
					action.meta.cancelRequested = true
					action.meta.revision = Number(action.meta.revision) + 1
					action.meta.event = null
					const actions = (chat.actions ??= {})
					actions[id] = action
				}
		}
		for (const message of chat.messages)
			if (message.compact && message.compact.source !== compactSource(message)) delete message.compact
		if (
			previousMessages !== undefined &&
			this.liveEnabled &&
			!isInternalSessionMetadata(JSON.stringify(chat.metadata.meta))
		) {
			try {
				recordReplyChanges(
					this.directory,
					chat.metadata.id,
					previousMessages ?? [],
					chat.messages,
					this.userId,
					chat,
				)
			} catch {
				console.warn("Could not update chat read state; its existing value has been preserved")
			}
		}
		const durable = structuredClone(chat)
		for (const message of durable.messages)
			if (message.state === "streaming") message.content = { version: message.content.version, parts: [] }
		inheritDocumentRevision(chat, durable)
		writeDocument(this.directory, durable, createOnly, expectedSha256)
		chat.metadata.revision = durable.metadata.revision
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
		if (cached?.fingerprint === fingerprint)
			return (JSON.parse(cached.session.meta) as { deleted?: boolean }).deleted
				? null
				: structuredClone(cached.session)
		try {
			const chat = this.readCached(id)
			return chat && !chat.metadata.meta.deleted ? fileSessionRecord(chat) : null
		} catch (error) {
			const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
			try {
				const metadata = parseChatMetadata(readFileSync(fd, "utf8"))
				if (metadata.id !== id || metadata.meta.deleted) throw error
				const session = {
					...fileSessionRecord({ metadata, messages: [] }),
					history_error: error instanceof Error ? error.message : "Conversation needs repair",
				}
				this.summaries.set(id, { fingerprint, session })
				return session
			} finally {
				closeSync(fd)
			}
		}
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
		if (state === "streaming" && this.liveEnabled) {
			let live = liveMessages.get(this.path(sessionId))
			if (!live) liveMessages.set(this.path(sessionId), (live = new Map<number, FileChatMessage>()))
			live.set(message.id, structuredClone(message))
		}
		return message
	}

	updateMessage(
		sessionId: string,
		id: number,
		operation: (message: FileChatMessage) => void,
		now = Date.now(),
	): FileChatMessage | null {
		const chat = this.read(sessionId)
		const message = chat?.messages.find((message) => message.id === id)
		if (!chat || !message) return null
		const previousState = message.state
		operation(message)
		if (message.id !== id || message.session_id !== sessionId) throw new Error("Cannot change a message's identity")
		if (this.liveEnabled && message.state === "streaming") {
			if (previousState !== "streaming") this.write(chat)
			let live = liveMessages.get(this.path(sessionId))
			if (!live) liveMessages.set(this.path(sessionId), (live = new Map<number, FileChatMessage>()))
			live.set(id, structuredClone(message))
			return message
		}
		chat.metadata.updated_at = now
		this.write(chat)
		liveMessages.get(this.path(sessionId))?.delete(id)
		return message
	}

	deleteMessage(sessionId: string, id: number, now = Date.now()): boolean {
		const chat = this.read(sessionId)
		if (!chat?.messages.some((message) => message.id === id)) return false
		chat.messages = chat.messages.filter((message) => message.id !== id)
		chat.metadata.updated_at = now
		this.write(chat)
		liveMessages.get(this.path(sessionId))?.delete(id)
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
		const chat = this.read(id)
		if (!chat) return false
		const pending = [chat.actions ?? {}, ...chat.messages.map((message) => message.actions ?? {})]
			.flatMap((items) => Object.entries(items))
			.filter(([, action]) => ["queued", "running", "pending"].includes(action.meta.status as string))
		if (pending.length) {
			chat.actions = Object.fromEntries(pending)
			for (const action of Object.values(chat.actions)) {
				action.meta.cancelRequested = true
				action.meta.event = null
			}
			chat.messages = []
			delete chat.note
			delete chat.state
			chat.metadata.name = ""
			chat.metadata.meta = { deleted: true }
			this.write(chat)
		} else rmSync(this.path(id))
		clearMessageEmbeddings(this.directory, id)
		removeContextSnapshot(this.directory, id)
		this.cache.delete(id)
		this.summaries.delete(id)
		this.failures.delete(id)
		if (this.liveEnabled) {
			liveMessages.delete(this.path(id))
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
