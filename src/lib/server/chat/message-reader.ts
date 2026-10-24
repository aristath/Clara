import { createHash } from "node:crypto"
import { join } from "node:path"
import { chatStore, type FileChatStore } from "./file-store"
import { readChatRecord, writeChatRecord } from "./file-records"
import { sessionIsLocked } from "./privacy"
import { searchableMessageText, messageAttachmentReferences } from "./search"
import { previewText, MODEL_RESULT_BYTES } from "../tools/result-context"
import type { ToolContext, ToolResult } from "../tools/types"
import { isContinuation } from "./continuation"

interface Reader {
	version: 1
	sessionId: string
	requestId: number
	messages: { id: number; hash: string }[]
	index: number
	offset: number
	lastRead?: number
	finished?: boolean
	invocation?: string
	previous?: { index: number; offset: number }
}

function path(files: FileChatStore, owner: string) {
	const key = createHash("sha256").update(owner).digest("hex")
	return join(files.directory, ".readers", `${key}.json`)
}
function digest(text: string) {
	return createHash("sha256").update(text).digest("hex")
}
function accessible(files: FileChatStore, sessionId: string) {
	const session = files.session(sessionId)
	if (!session) throw new Error("Conversation not found")
	if (sessionIsLocked(session, files.userId, files)) throw new Error("Session is locked")
}

function validReader(reader: Reader): boolean {
	return (
		reader.version === 1 &&
		typeof reader.sessionId === "string" &&
		Array.isArray(reader.messages) &&
		reader.messages.every(
			(message) => Number.isSafeInteger(message.id) && message.id > 0 && /^[a-f0-9]{64}$/.test(message.hash),
		) &&
		Number.isSafeInteger(reader.index) &&
		reader.index >= 0 &&
		reader.index <= reader.messages.length &&
		Number.isSafeInteger(reader.offset) &&
		reader.offset >= 0 &&
		(!reader.previous ||
			(Number.isSafeInteger(reader.previous.index) &&
				reader.previous.index >= 0 &&
				reader.previous.index <= reader.messages.length &&
				Number.isSafeInteger(reader.previous.offset) &&
				reader.previous.offset >= 0))
	)
}

/** A bookmark records what was read, never that it was checked or remembered. */
export function nextChatMessage(args: Record<string, unknown>, ctx: ToolContext = {}, files = chatStore()): ToolResult {
	const owner = ctx.sessionId
	if (!owner) throw new Error("Reading messages requires an active conversation")
	accessible(files, owner)
	const destination = path(files, owner)
	const saved = readChatRecord<Reader>(destination)
	const target = args.session_id ?? saved?.sessionId ?? owner
	if (typeof target !== "string" || !target.trim()) throw new Error("session_id must be a conversation ID")
	if (args.restart !== undefined && typeof args.restart !== "boolean") throw new Error("restart must be boolean")
	if (Object.keys(args).some((key) => !["session_id", "restart"].includes(key)))
		throw new Error("Use next_chat_message() to continue, or restart=true to start over")
	accessible(files, target)
	const replay = !!ctx.invocationId && saved?.invocation === ctx.invocationId && saved.sessionId === target
	let reader = (!replay && args.restart) || saved?.sessionId !== target ? null : saved
	const rows = files.messages(target).filter((row) => row.role === "user")
	reader ??= {
		version: 1,
		sessionId: target,
		requestId: requestId(files, owner),
		messages: rows.map((row) => ({
			id: row.id,
			hash: digest(searchableMessageText(row.content, false, row.role)),
		})),
		index: 0,
		offset: 0,
	}
	if (!validReader(reader) || reader.sessionId !== target)
		throw new Error("Conversation bookmark is unreadable; restart this reader")
	const position = replay && reader.previous ? reader.previous : { index: reader.index, offset: reader.offset }
	const source = reader.messages[position.index]
	if (!source) {
		reader.finished = true
		reader.previous = position
		reader.invocation = ctx.invocationId
		writeChatRecord(destination, reader)
		return {
			ok: true,
			text: "End of the selected user messages. Reading alone does not verify their memories.",
			data: { done: true },
		}
	}
	const row = rows.find((row) => row.id === source.id)
	const original = row && searchableMessageText(row.content, false, row.role)
	if (original === undefined || digest(original) !== source.hash)
		throw new Error(
			"This original message changed or was removed. Restart the reader to select the current conversation",
		)
	const characters = [...original]
	const page = previewText(
		characters.slice(position.offset).join(""),
		Math.max(512, (ctx.maxResultBytes ?? MODEL_RESULT_BYTES) - 2048),
	)
	const end = position.offset + [...page].length
	const more = end < characters.length
	if (!replay) {
		reader.requestId = requestId(files, owner)
		reader.previous = position
		reader.index = more ? position.index : position.index + 1
		reader.offset = more ? end : 0
		reader.lastRead = row!.id
		reader.invocation = ctx.invocationId
		writeChatRecord(destination, reader)
	}
	return {
		ok: true,
		text: `Original user message #${row!.id}${position.offset ? " (continued)" : ""}:\n${page}`,
		data: {
			session_id: target,
			message_id: row!.id,
			...(more ? { continued: true } : {}),
			attachments: messageAttachmentReferences(row!.content),
			instruction: more
				? "Call next_chat_message again for the rest of this message."
				: "Check this message before requesting the next one.",
		},
	}
}

/** Exact source for capture during an ongoing read; a new substantive user request ends that association. */
export function readerSource(
	sessionId: string,
	files = chatStore(),
): { session_id: string; message_id: number } | undefined {
	const reader = readChatRecord<Reader>(path(files, sessionId))
	if (
		!reader ||
		!validReader(reader) ||
		reader.finished ||
		!reader.lastRead ||
		requestId(files, sessionId) !== reader.requestId
	)
		return
	accessible(files, reader.sessionId)
	const source = reader.messages.find((message) => message.id === reader.lastRead)
	const original = files.messages(reader.sessionId).find((message) => message.id === reader.lastRead)
	if (!source || !original || digest(searchableMessageText(original.content, false, original.role)) !== source.hash)
		throw new Error("The selected original changed after reading; read it again before saving a memory")
	return { session_id: reader.sessionId, message_id: reader.lastRead }
}

function requestId(files: FileChatStore, sessionId: string) {
	return (
		files
			.messages(sessionId)
			.findLast(
				(row) => row.role === "user" && !isContinuation(searchableMessageText(row.content, false, row.role)),
			)?.id ?? 0
	)
}

export function readerContext(sessionId: string, files = chatStore()): Record<string, unknown> | undefined {
	const reader = readChatRecord<Reader>(path(files, sessionId))
	if (!reader || !validReader(reader) || reader.finished || requestId(files, sessionId) !== reader.requestId) return
	try {
		accessible(files, reader.sessionId)
	} catch {
		return
	}
	return {
		session_id: reader.sessionId,
		last_read_message: reader.lastRead ?? null,
		...(reader.offset ? { more_of_this_message: true } : {}),
		remaining_messages: reader.messages.length - reader.index,
		note: "This is your reading position, not proof that a memory was checked or saved.",
	}
}
