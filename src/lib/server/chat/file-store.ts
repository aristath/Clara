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

/** All mutations are synchronous: no await can interleave two read-modify-write operations. */
export class FileChatStore {
	readonly directory: string
	readonly userId: string

	constructor(directory = chatsDirectory(), userId = currentUserId()) {
		this.directory = directory
		this.userId = userId
	}

	private root(create = false): boolean {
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
		const path = this.path(id)
		if (!this.root() || !existsSync(path)) return null
		if (!lstatSync(path).isFile() || lstatSync(path).isSymbolicLink())
			throw new Error("Chat files must be regular files")
		const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
		try {
			const chat = parseMarkdownChat(readFileSync(fd, "utf8"))
			if (chat.metadata.id !== id) throw new Error("Conversation ID does not match its filename")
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
		this.root(true)
		const path = this.path(chat.metadata.id)
		if (existsSync(path)) {
			if (createOnly) throw new Error(`Conversation '${chat.metadata.id}' already exists`)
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
		publishSyncAvailable(this.userId, "sessions")
		publishSyncAvailable(this.userId, "messages")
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
		publishSyncAvailable(this.userId, "sessions")
		publishSyncAvailable(this.userId, "messages")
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

export function chatStore(userId = currentUserId()): FileChatStore {
	return new FileChatStore(chatsDirectory(userId), userId)
}
