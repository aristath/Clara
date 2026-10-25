import { createHash } from "node:crypto"
import { rmSync } from "node:fs"
import { join } from "node:path"
import { normalizeDisplayContent, reasoningSegments, type MessagePart } from "@clara/shared"
import { emitActivity } from "../observability/activity.ts"
import { assertChatDirectory, readChatRecord, writeChatRecord } from "./file-records.ts"
import type { FileChatMessage } from "./markdown.ts"

interface ReadState {
	version: 1
	throughId: number
	pending: Record<string, string>
}

/** Public output only: changes to thoughts and tool receipts do not create unread replies. */
export function publicReplyToken(message: FileChatMessage): string | null {
	if (message.role !== "assistant" || message.state !== "final" || message.kind === "summary") return null
	let thinking = false
	const parts = normalizeDisplayContent(message.content).parts.flatMap<MessagePart>((part) => {
		if (part.type === "text") {
			const segments = reasoningSegments((thinking ? "<think>" : "") + part.text)
			thinking = segments.at(-1)?.unclosed === true
			const text = segments
				.filter((segment) => segment.type === "MESSAGE")
				.map((segment) => segment.body)
				.join("")
			return text.trim() ? [{ type: "text", text }] : []
		}
		return !thinking && (part.type === "image" || part.type === "audio" || part.type === "video") ? [part] : []
	})
	return parts.length ? createHash("sha256").update(JSON.stringify(parts)).digest("hex") : null
}

function pathFor(directory: string, sessionId: string): string {
	if (!/^[a-zA-Z0-9_-]{1,180}$/.test(sessionId)) throw new Error("Invalid conversation ID")
	return join(directory, ".read-state", `${sessionId}.json`)
}

function readState(directory: string, sessionId: string): ReadState | null {
	const value = readChatRecord<ReadState>(pathFor(directory, sessionId))
	if (!value) return null
	if (
		value.version !== 1 ||
		!Number.isSafeInteger(value.throughId) ||
		value.throughId < 0 ||
		!value.pending ||
		typeof value.pending !== "object" ||
		Array.isArray(value.pending) ||
		Object.entries(value.pending).some(
			([id, token]) =>
				!/^[1-9]\d*$/.test(id) ||
				!Number.isSafeInteger(Number(id)) ||
				typeof token !== "string" ||
				!/^[a-f0-9]{64}$/.test(token),
		)
	)
		throw new Error("Invalid chat read state; the saved record has been preserved")
	return value
}

export function pendingReadTokens(directory: string, sessionId: string): Record<string, string> {
	return readState(directory, sessionId)?.pending ?? {}
}

/** Called only after canonical publication. Existing transcripts acquire no historical unread backlog. */
export function recordReplyChanges(
	directory: string,
	sessionId: string,
	previous: FileChatMessage[],
	messages: FileChatMessage[],
	userId: string,
): void {
	const prior = new Map(previous.map((message) => [String(message.id), publicReplyToken(message)]))
	const current = new Map(
		messages.flatMap((message) => {
			const token = publicReplyToken(message)
			return token ? [[String(message.id), token] as const] : []
		}),
	)
	const saved = readState(directory, sessionId)
	const state = saved ?? { version: 1 as const, throughId: 0, pending: {} }
	const pending = Object.fromEntries(Object.entries(state.pending).filter(([id]) => current.has(id)))
	for (const [id, token] of current) if (prior.get(id) !== token) pending[id] = token
	if (JSON.stringify(pending) === JSON.stringify(state.pending)) return
	writeChatRecord(pathFor(directory, sessionId), { ...state, pending })
	emitActivity({ type: "chat.read-state.updated", userId, sessionId })
}

/** Each version is acknowledged separately, so stale tabs cannot clear newer output or offscreen replies. */
export function acknowledgeReplies(
	directory: string,
	sessionId: string,
	messages: FileChatMessage[],
	receipts: { id: number; token: string }[],
	userId: string,
): { id: number; token: string }[] {
	const state = readState(directory, sessionId) ?? { version: 1 as const, throughId: 0, pending: {} }
	const current = new Map(messages.map((message) => [message.id, publicReplyToken(message)]))
	const accepted = receipts.filter((receipt) => current.get(receipt.id) === receipt.token)
	let changed = false
	for (const receipt of accepted) {
		if (state.pending[receipt.id] === receipt.token) {
			delete state.pending[receipt.id]
			changed = true
		}
		if (receipt.id > state.throughId) {
			state.throughId = receipt.id
			changed = true
		}
	}
	if (changed) {
		writeChatRecord(pathFor(directory, sessionId), state)
		emitActivity({ type: "chat.read-state.updated", userId, sessionId })
	}
	return accepted
}

export function removeReadState(directory: string, sessionId: string): void {
	const path = pathFor(directory, sessionId)
	assertChatDirectory(join(directory, ".read-state"))
	rmSync(path, { force: true })
}
