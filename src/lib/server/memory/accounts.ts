import { chatStore, type FileChatStore } from "../chat/file-store.ts"
import { sessionIsLocked } from "../chat/privacy.ts"
import { currentUserId } from "../core/users.ts"
import { isInternalSessionMetadata } from "../chat/internal-sessions.ts"

export interface MemorySource {
	session_id: string
	message_id: number
	part: number
	recorded_at: string
}
export interface OriginalAccount {
	text: string
	source?: MemorySource
}
export interface SourceSelection {
	session_id: string
	message_id: number
}

export function object(value: unknown, field: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${field} must be an object`)
	return value as Record<string, unknown>
}
export function onlyKeys(value: Record<string, unknown>, keys: string[], field: string): void {
	if (Object.keys(value).some((key) => !keys.includes(key))) throw new Error(`Unknown ${field} field`)
}
export function text(value: unknown, field: string): string {
	if (typeof value !== "string" || !value.trim()) throw new Error(`${field} must be a nonempty string`)
	return value
}
function messageId(value: unknown): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1)
		throw new Error("message_id must be a positive integer")
	return value
}

export function sourceSelections(value: unknown): SourceSelection[] {
	if (!Array.isArray(value) || !value.length) throw new Error("sources must be a nonempty array")
	const seen = new Set<string>()
	return value.map((item) => {
		const source = object(item, "source")
		onlyKeys(source, ["session_id", "message_id"], "source")
		const selection = {
			session_id: text(source.session_id, "session_id"),
			message_id: messageId(source.message_id),
		}
		const key = JSON.stringify(selection)
		if (seen.has(key)) throw new Error("Select each source message only once")
		seen.add(key)
		return selection
	})
}

/** Read exactly the selected user messages, never the intervening conversation. */
export function resolveAccounts(selections: SourceSelection[], files: FileChatStore = chatStore()): OriginalAccount[] {
	if (files.userId !== currentUserId()) throw new Error("Source store does not belong to the requesting user")
	return selections.flatMap((selection) => {
		const session = files.session(selection.session_id)
		if (!session) throw new Error("Source conversation not found")
		if (sessionIsLocked(session, files.userId, files)) throw new Error("Source conversation is locked")
		if (isInternalSessionMetadata(session.meta))
			throw new Error("Private runtime inputs are not original user testimony")
		const message = files.messages(selection.session_id).find((row) => row.id === selection.message_id)
		if (message?.role !== "user") throw new Error("Source must be an original, final user message")
		const accounts: OriginalAccount[] = []
		for (const [part, content] of message.content.parts.entries()) {
			if (content.type !== "text" || !content.text.trim()) continue
			accounts.push({
				text: content.text,
				source: { ...selection, part, recorded_at: new Date(message.created_at).toISOString() },
			})
		}
		if (!accounts.length) throw new Error("Selected user message has no text account; transcribe audio first")
		return accounts
	})
}

export function prepareAccounts(args: Record<string, unknown>, files?: FileChatStore): OriginalAccount[] {
	onlyKeys(args, ["account", "sources"], "account input")
	if (args.sources !== undefined) {
		if (args.account !== undefined) throw new Error("Supply account or sources, not both")
		return resolveAccounts(sourceSelections(args.sources), files)
	}
	return [{ text: text(args.account, "account") }]
}

export function validateAccounts(value: unknown): OriginalAccount[] {
	if (!Array.isArray(value) || !value.length) throw new Error("accounts must be a nonempty array")
	const accounts = value.map((item) => {
		const account = object(item, "account")
		onlyKeys(account, ["text", "source"], "account")
		const original: OriginalAccount = { text: text(account.text, "account.text") }
		if (account.source !== undefined) {
			const source = object(account.source, "source")
			onlyKeys(source, ["session_id", "message_id", "part", "recorded_at"], "source")
			if (typeof source.part !== "number" || !Number.isSafeInteger(source.part) || source.part < 0)
				throw new Error("source.part must be a nonnegative integer")
			const recorded = text(source.recorded_at, "source.recorded_at")
			if (!Number.isFinite(Date.parse(recorded)) || new Date(recorded).toISOString() !== recorded)
				throw new Error("source.recorded_at must be an ISO timestamp")
			original.source = {
				session_id: text(source.session_id, "session_id"),
				message_id: messageId(source.message_id),
				part: source.part,
				recorded_at: recorded,
			}
		}
		return original
	})
	if (accounts.some((account) => !!account.source) && accounts.some((account) => !account.source))
		throw new Error("Do not mix supplied accounts with chat-sourced accounts")
	return accounts
}

export function verifyAccounts(accounts: OriginalAccount[], files?: FileChatStore): void {
	if (!accounts[0].source) return
	const selections = [
		...new Map(
			accounts.map(({ source }) => [
				JSON.stringify({
					session_id: source!.session_id,
					message_id: source!.message_id,
				}),
				{ session_id: source!.session_id, message_id: source!.message_id },
			]),
		).values(),
	]
	if (JSON.stringify(resolveAccounts(selections, files)) !== JSON.stringify(accounts))
		throw new Error("Original account differs from its source; prepare it again before saving")
}
