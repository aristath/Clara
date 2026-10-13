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
import { normalizeContent, type MessageRole } from "@clara/shared"
import { currentUserId, userDataDir } from "../core/users.ts"
import { publishSyncAvailable } from "../sync/change-signal.ts"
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
		return snapshot
	}

	private readCached(id: string): MarkdownChat | null {
		const path = this.path(id)
		if (!this.root() || !existsSync(path)) return null
		const stat = lstatSync(path, { bigint: true })
		if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Chat files must be regular files")
		const fingerprint = `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
		const cached = this.cache.get(id)
		if (cached?.fingerprint === fingerprint) return cached.chat
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
		try {
			const chat = parseMarkdownChat(readFileSync(fd, "utf8"))
			if (chat.metadata.id !== id) throw new Error("Conversation ID does not match its filename")
			this.cache.delete(id)
			this.cache.set(id, { fingerprint, chat })
			// Only a small hot set is cached; the filesystem remains authoritative.
			if (this.cache.size > 4) this.cache.delete(this.cache.keys().next().value!)
			return chat
		} finally {
			closeSync(fd)
		}
	}

	list(): MarkdownChat[] {
		if (!this.root()) return []
		return readdirSync(this.directory)
			.filter((name) => name.endsWith(".md"))
			.sort()
			.map((name) => this.read(name.slice(0, -3))!)
	}

	/** Atomic replacement leaves the old transcript intact if serialization or writing fails. */
	write(chat: MarkdownChat, createOnly = false): void {
		const content = serializeMarkdownChat(chat)
		parseMarkdownChat(content)
		this.writeAtomic(this.path(chat.metadata.id), content, createOnly)
		this.cache.delete(chat.metadata.id)
		if (this.liveEnabled) {
			publishSyncAvailable(this.userId, "sessions")
			publishSyncAvailable(this.userId, "messages")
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

	/** Deleted legacy IDs must not be reused, especially by a phone carrying an older sync cursor. */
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
		rmSync(this.path(id))
		this.cache.delete(id)
		if (this.liveEnabled) {
			this.liveStore().delete(id)
			publishSyncAvailable(this.userId, "sessions")
			publishSyncAvailable(this.userId, "messages")
		}
		return true
	}

	findMessage(id: number): { chat: MarkdownChat; message: FileChatMessage } | null {
		for (const chat of this.list()) {
			const message = chat.messages.find((message) => message.id === id)
			if (message) return { chat, message }
		}
		return null
	}
}

const stores = new Map<string, FileChatStore>()
export function chatStore(userId = currentUserId()): FileChatStore {
	const directory = chatsDirectory(userId)
	let store = stores.get(directory)
	if (!store) {
		store = new FileChatStore(directory, userId)
		stores.set(directory, store)
	}
	return store
}
