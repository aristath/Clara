import { createHash } from "node:crypto"
import { chatStore, type FileChatStore } from "../chat/file-store"
import { sessionIsLocked } from "../chat/privacy"
import { visibleAssistantContent } from "../chat/assistant-content"
import { currentUserId } from "../core/users"
import { isInternalSessionMetadata } from "../chat/internal-sessions"
import {
	object,
	onlyKeys,
	sourceSelections,
	validateAccounts,
	type MemorySource,
	type SourceSelection,
} from "./accounts"

/** Context is evidence for interpretation, never another original user account. */
export interface ContextSource extends MemorySource {
	role: "user" | "assistant"
	sha256: string
}

export function resolveContextSources(value: unknown, files: FileChatStore = chatStore()): ContextSource[] {
	if (value === undefined || (Array.isArray(value) && value.length === 0)) return []
	if (files.userId !== currentUserId()) throw new Error("Context store does not belong to the requesting user")
	return sourceSelections(value).flatMap((selection) => {
		const session = files.session(selection.session_id)
		if (!session) throw new Error("Context conversation not found")
		if (sessionIsLocked(session, files.userId, files)) throw new Error("Context conversation is locked")
		const message = files.messages(selection.session_id).find((row) => row.id === selection.message_id)
		if (!message || (message.role !== "user" && message.role !== "assistant"))
			throw new Error("Context must be a final user or assistant message")
		if (message.role === "user" && isInternalSessionMetadata(session.meta))
			throw new Error("A private runtime opening is not user context; select the actual reflection")
		const role = message.role
		const parts = message.content.parts.flatMap((part, index) => {
			if (part.type !== "text") return []
			const content = role === "assistant" ? visibleAssistantContent(part.text) : part.text
			if (!content.trim()) return []
			return [
				{
					...selection,
					part: index,
					recorded_at: new Date(message.created_at).toISOString(),
					role,
					sha256: createHash("sha256").update(content).digest("hex"),
				},
			]
		})
		if (!parts.length) throw new Error("Context message has no visible text")
		return parts
	})
}

export function validateContextSources(value: unknown): ContextSource[] {
	if (value === undefined) return []
	if (!Array.isArray(value)) throw new Error("context must be an array")
	const seen = new Set<string>()
	return value.map((item) => {
		const input = object(item, "context source")
		onlyKeys(input, ["session_id", "message_id", "part", "recorded_at", "role", "sha256"], "context source")
		const { role, sha256, ...source } = input
		// Share the original-account source validator, including ISO time and part validation.
		const verified = validateAccounts([{ text: "context", source }])[0].source!
		if (role !== "user" && role !== "assistant") throw new Error("Invalid context role")
		if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256)) throw new Error("Invalid context sha256")
		const key = JSON.stringify([verified.session_id, verified.message_id, verified.part])
		if (seen.has(key)) throw new Error("Select each context part only once")
		seen.add(key)
		return { ...verified, role, sha256 }
	})
}

export function verifyContextSources(context: ContextSource[], files?: FileChatStore): void {
	if (!context.length) return
	const selections: SourceSelection[] = [
		...new Map(
			context.map((source) => [
				JSON.stringify([source.session_id, source.message_id]),
				{ session_id: source.session_id, message_id: source.message_id },
			]),
		).values(),
	]
	if (JSON.stringify(resolveContextSources(selections, files)) !== JSON.stringify(context))
		throw new Error("Context differs from its source; prepare it again before saving")
}
