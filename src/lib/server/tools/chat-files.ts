import { createHash } from "node:crypto"
import { readFileSync, openSync, closeSync, constants } from "node:fs"
import { isAbsolute, relative, resolve, sep } from "node:path"
import { chatStore, FileChatStore } from "../chat/file-store"
import { parseMarkdownChat, selectedMessageDocument } from "../chat/markdown"
import { maskedSessionName, sessionIsLocked } from "../chat/privacy"
import { hasRunningChatRun } from "../chat/run-state"
import { MODEL_RESULT_BYTES } from "./result-context"
import { optionalFiniteNumberArg, requiredStringArg, stringArg, type BuiltinTool, type ToolResult } from "./types"

function readText(path: string): string {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
	try {
		return readFileSync(fd, "utf8")
	} finally {
		closeSync(fd)
	}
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
	const original = readText(chosen.absolute)
	let text = original
	if (args.message_id !== undefined) {
		if (!Number.isSafeInteger(args.message_id)) throw new Error("message_id must be a message ID")
		text = selectedMessageDocument(original, args.message_id as number)
	}
	const characters = [...text]
	const offset = optionalFiniteNumberArg(args.offset, "offset") ?? 0
	const maximum = optionalFiniteNumberArg(args.max_chars, "max_chars") ?? 16000
	if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(maximum) || maximum < 1 || maximum > 16000)
		throw new Error("Invalid file page")
	const candidate = characters.slice(offset, offset + maximum)
	const byteLimit = Math.max(0, budget - 1024)
	let end = candidate.length
	if (Buffer.byteLength(candidate.join("")) > byteLimit) {
		let low = 0,
			high = end
		while (low < high) {
			const mid = Math.ceil((low + high) / 2)
			if (Buffer.byteLength(candidate.slice(0, mid).join("")) <= byteLimit) low = mid
			else high = mid - 1
		}
		end = low
	}
	if (!end && offset < characters.length) throw new Error("File read budget is too small")
	const page = candidate.slice(0, end).join("")
	const next = offset + [...page].length
	return {
		ok: true,
		text: page,
		data: {
			path: chosen.path,
			...(chosen.historyError ? { history_error: chosen.historyError } : {}),
			sha256: createHash("sha256").update(original).digest("hex"),
			offset,
			endOffset: next,
			totalCharacters: characters.length,
			nextOffset: next < characters.length ? next : null,
		},
	}
}
export function writeChatFile(args: Record<string, unknown>, files = chatStore()): ToolResult {
	const chosen = target(requiredStringArg(args.path, "path"), files)
	if (hasRunningChatRun(chosen.id))
		throw new Error("Finish or stop the active run before editing its conversation file")
	const previous = readText(chosen.absolute)
	if (
		requiredStringArg(args.expected_sha256, "expected_sha256") !==
		createHash("sha256").update(previous).digest("hex")
	)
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
				query = requiredStringArg(args.query, "query").toLocaleLowerCase(),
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
				const text = readText(chosen.absolute),
					lower = text.toLocaleLowerCase()
				let start = 0
				while (matches.length < limit) {
					const index = lower.indexOf(query, start)
					if (index < 0) break
					const from = Math.max(0, index - 160)
					matches.push({
						path: chosen.path,
						offset: [...text.slice(0, from)].length,
						text: text.slice(from, index + query.length + 240),
					})
					start = index + Math.max(1, query.length)
				}
				if (matches.length >= limit) break
			}
			return { ok: true, text: JSON.stringify(matches), data: { count: matches.length } }
		},
	},
]
