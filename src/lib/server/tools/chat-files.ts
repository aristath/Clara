import { conversationQuery } from "../chat/conversation-engine"
import { isAbsolute, relative, resolve, sep } from "node:path"
import { chatStore, FileChatStore } from "../chat/file-store"
import { parseMarkdownChat, selectedMessageDocument } from "../chat/markdown"
import { maskedSessionName, sessionIsLocked } from "../chat/privacy"
import { hasRunningChatRun } from "../chat/run-state"
import { MODEL_RESULT_BYTES } from "./result-context"
import { optionalFiniteNumberArg, requiredStringArg, stringArg, type BuiltinTool, type ToolResult } from "./types"

function readText(directory: string, id: string): { text: string; sha256: string } {
	return conversationQuery({ op: "raw", directory, id })
}

function target(path: string, files: FileChatStore) {
	const root = resolve(files.directory),
		absolute = resolve(root, path),
		inside = relative(root, absolute)
	if (!inside || isAbsolute(inside) || inside.startsWith(`..${sep}`))
		throw new Error("Path must be a chat Markdown file inside your chats folder")
	const parts = inside.split(sep)
	if (
		!(parts.length === 1 || (parts.length === 2 && ["archived", "workers"].includes(parts[0]))) ||
		!parts.at(-1)!.endsWith(".md")
	)
		throw new Error("Only chat Markdown files are accessible")
	const id = parts.at(-1)!.slice(0, -3)
	const canonical = files.path(id)
	const session = files.session(id)
	if (!session) throw new Error("Conversation not found")
	if (sessionIsLocked(session, files.userId, files)) throw new Error("Session is locked")
	if (!session.history_error) files.read(id)
	return { id, absolute: canonical, path: relative(root, canonical), historyError: session.history_error }
}

export function readChatFile(
	args: Record<string, unknown>,
	files = chatStore(),
	budget = MODEL_RESULT_BYTES,
): ToolResult {
	const chosen = target(requiredStringArg(args.path, "path"), files)
	const original = readText(files.directory, chosen.id)
	let text = original.text
	if (args.message_id !== undefined) {
		if (!Number.isSafeInteger(args.message_id)) throw new Error("message_id must be a message ID")
		text = selectedMessageDocument(original.text, args.message_id as number)
	}
	const offset = optionalFiniteNumberArg(args.offset, "offset") ?? 0
	const maximum = optionalFiniteNumberArg(args.max_chars, "max_chars") ?? 16000
	const page = conversationQuery<{
		text: string
		offset: number
		endOffset: number
		totalCharacters: number
		nextOffset: number | null
	}>({ op: "file-page", text, offset, maximum, budget })
	return {
		ok: true,
		text: page.text,
		data: {
			path: chosen.path,
			...(chosen.historyError ? { history_error: chosen.historyError } : {}),
			sha256: original.sha256,
			offset: page.offset,
			endOffset: page.endOffset,
			totalCharacters: page.totalCharacters,
			nextOffset: page.nextOffset,
		},
	}
}
export function writeChatFile(args: Record<string, unknown>, files = chatStore()): ToolResult {
	const chosen = target(requiredStringArg(args.path, "path"), files)
	if (hasRunningChatRun(chosen.id))
		throw new Error("Finish or stop the active run before editing its conversation file")
	const previous = readText(files.directory, chosen.id)
	if (requiredStringArg(args.expected_sha256, "expected_sha256") !== previous.sha256)
		throw new Error("Conversation changed; read the current file before editing")
	const content = stringArg(args.content, "content")
	let chat = parseMarkdownChat(content)
	if (args.message_id !== undefined) {
		if (
			!Number.isSafeInteger(args.message_id) ||
			chat.messages.length !== 1 ||
			chat.messages[0].id !== args.message_id
		)
			throw new Error("A targeted edit must contain exactly the selected message")
		const current = files.read(chosen.id)!
		const index = current.messages.findIndex((message) => message.id === args.message_id)
		if (index < 0) throw new Error("Message not found")
		current.messages[index] = chat.messages[0]
		chat = current
	}
	if (chat.metadata.id !== chosen.id) throw new Error("Cannot change conversation identity")
	const ids = new Set(chat.messages.map((message) => message.id))
	for (const other of files.list())
		if (other.metadata.id !== chosen.id && other.messages.some((message) => ids.has(message.id)))
			throw new Error("Message IDs must be unique across conversations")
	// Keep allocations ahead of any IDs introduced through an explicit file edit.
	files.seedMessageSequence(chat.messages.reduce((max, message) => Math.max(max, message.id), 0))
	files.write(chat, false, requiredStringArg(args.expected_sha256, "expected_sha256"))
	return {
		ok: true,
		text: "Conversation file saved.",
		data: { path: relative(files.directory, files.path(chosen.id)) },
	}
}

export const chatFileTools: BuiltinTool[] = [
	{
		name: "chat_read_file",
		definition: {
			type: "function",
			function: {
				name: "chat_read_file",
				description: "",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "" },
						message_id: {
							type: "integer",
							description:
								"Optional: read or replace one complete message block, retaining the rest of the conversation.",
						},
						offset: { type: "integer", minimum: 0, description: "" },
						max_chars: { type: "integer", minimum: 1, maximum: 16000, description: "" },
					},
					required: ["path"],
				},
			},
		},
		execute: (args, ctx) => readChatFile(args, chatStore(), ctx?.maxResultBytes),
	},
	{
		name: "chat_write_file",
		definition: {
			type: "function",
			function: {
				name: "chat_write_file",
				description: "",
				parameters: {
					type: "object",
					properties: {
						path: { type: "string", description: "" },
						message_id: {
							type: "integer",
							description:
								"Optional: read or replace one complete message block, retaining the rest of the conversation.",
						},
						content: { type: "string", description: "" },
						expected_sha256: { type: "string", description: "" },
					},
					required: ["path", "content", "expected_sha256"],
				},
			},
		},
		execute: (args) => writeChatFile(args),
	},
	{
		name: "chat_list_files",
		definition: {
			type: "function",
			function: { name: "chat_list_files", description: "", parameters: { type: "object", properties: {} } },
		},
		execute: () => {
			const files = chatStore()
			return {
				ok: true,
				text: JSON.stringify(
					files.list().map((chat) => {
						let locked = false
						try {
							target(`${chat.metadata.id}.md`, files)
						} catch {
							locked = true
						}
						return {
							path: relative(files.directory, files.path(chat.metadata.id)),
							title: locked
								? maskedSessionName({ id: chat.metadata.id, name: chat.metadata.name })
								: chat.metadata.name,
							archived: chat.metadata.archived_at !== null,
							locked,
						}
					}),
				),
			}
		},
	},
	{
		name: "chat_search_files",
		definition: {
			type: "function",
			function: {
				name: "chat_search_files",
				description: "",
				parameters: {
					type: "object",
					properties: {
						query: { type: "string", description: "" },
						path: { type: "string", description: "" },
						limit: { type: "integer", minimum: 1, maximum: 50, description: "" },
					},
					required: ["query"],
				},
			},
		},
		execute: (args) => {
			const files = chatStore(),
				query = requiredStringArg(args.query, "query"),
				limit = optionalFiniteNumberArg(args.limit, "limit") ?? 20
			if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) throw new Error("Invalid search limit")
			const names =
				typeof args.path === "string" ? [args.path] : files.list().map((chat) => `${chat.metadata.id}.md`)
			const matches: { path: string; offset: number; text: string }[] = []
			for (const name of names) {
				let chosen: ReturnType<typeof target>
				try {
					chosen = target(name, files)
				} catch (error) {
					if (args.path !== undefined) throw error
					continue
				}
				const { text } = readText(files.directory, chosen.id)
				const found = conversationQuery<{ offset: number; text: string }[]>({
					op: "file-search",
					text,
					query,
					limit: limit - matches.length,
				})
				matches.push(...found.map((match) => ({ path: chosen.path, ...match })))
				if (matches.length >= limit) break
			}
			return { ok: true, text: JSON.stringify(matches), data: { count: matches.length } }
		},
	},
]
