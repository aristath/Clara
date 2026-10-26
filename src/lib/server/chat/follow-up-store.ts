import { createHash } from "node:crypto"
import { documents, readChatState, saveChatState } from "./document.ts"
import type { FileChatMessage, MarkdownChat } from "./markdown"

export interface FollowUp {
	sessionId: string
	sourceRunId: string
	sourceMessageId: number
	startedAt: number
	lastUserId: number
	requests: { id: string; seconds: number }[]
	dueAt: number | null
	sourceHash: string | null
	status: "pending" | "claimed" | "finished" | "cancelled"
	runId?: string
}

export function readFollowUp(directory: string, id: string): FollowUp | null {
	const value = readChatState<FollowUp>(directory, id, "followUp")
	if (
		value &&
		(value.sessionId !== id ||
			!Array.isArray(value.requests) ||
			!value.requests.length ||
			!value.requests.every((r) => typeof r.id === "string" && Number.isFinite(r.seconds) && r.seconds >= 0) ||
			!Number.isSafeInteger(value.sourceMessageId) ||
			typeof value.sourceRunId !== "string" ||
			!Number.isFinite(value.startedAt) ||
			!Number.isSafeInteger(value.lastUserId) ||
			(value.dueAt !== null &&
				!(typeof value.dueAt === "number" && Number.isFinite(value.dueAt) && value.dueAt >= 0)) ||
			(value.sourceHash !== null &&
				(typeof value.sourceHash !== "string" || !/^[a-f0-9]{64}$/.test(value.sourceHash))) ||
			!(["pending", "claimed", "finished", "cancelled"] as unknown[]).includes(value.status) ||
			(value.status === "claimed" && typeof value.runId !== "string"))
	)
		throw new Error("Follow-up record is unreadable; it has not been replaced")
	return value
}
export function saveFollowUp(directory: string, value: FollowUp): void {
	saveChatState(directory, value.sessionId, "followUp", value)
}
export function pendingFollowUps(directory: string): FollowUp[] {
	return documents(directory)
		.map((chat) => chat.state?.followUp as FollowUp | undefined)
		.filter((value): value is FollowUp => !!value && (value.status === "pending" || value.status === "claimed"))
}
export function cancelFollowUp(directory: string, id: string): void {
	const value = readFollowUp(directory, id)
	if (value && (value.status === "pending" || value.status === "claimed"))
		saveFollowUp(directory, { ...value, status: "cancelled" })
}
export function followUpSourceHash(message: FileChatMessage): string {
	// Late tool receipts/attachments are observations, not edits to Clara's authored words.
	return createHash("sha256")
		.update(JSON.stringify(message.content.parts.filter((part) => part.type === "text")))
		.digest("hex")
}

/** Called synchronously with canonical history writes, so a revert/unarchive cannot revive a timer. */
export function invalidateFollowUp(directory: string, chat: MarkdownChat, previous: FileChatMessage[] = []): void {
	const value = chat.state?.followUp as FollowUp | undefined
	if (!value || (value.status !== "pending" && value.status !== "claimed")) return
	const source = chat.messages.find((m) => m.id === value.sourceMessageId && m.role === "assistant")
	const old = previous.find((m) => m.id === value.sourceMessageId)
	if (
		chat.metadata.archived_at !== null ||
		chat.metadata.meta.system ||
		!source ||
		chat.messages.some((m) => m.role === "user" && m.id > value.lastUserId) ||
		(value.sourceHash !== null && followUpSourceHash(source) !== value.sourceHash) ||
		(old?.state === "final" && followUpSourceHash(old) !== followUpSourceHash(source))
	)
		(chat.state ??= {}).followUp = { ...value, status: "cancelled" }
}
