import { chatStore, chatsDirectory, ChatFileError, type FileChatStore } from "./file-store.ts"
import { currentUserId } from "../core/users.ts"
import { conversationStateQuery, persistConversationState } from "./state-engine.ts"
import { mutateConversation } from "./mutation-engine.ts"
import { GoTransportError } from "../core/go-engine.ts"

export type SessionMetadata = Record<string, unknown>

export interface PrivacySessionRow {
	id: string
	name: string
	meta?: string | null
}

const unlockedSessions = new Map<string, Map<string, { unlocked: boolean }>>()
export class SessionLockedError extends Error {
	constructor() {
		super("Session is locked")
		this.name = "SessionLockedError"
	}
}
export function parseSessionMetadata(value: unknown): SessionMetadata {
	if (typeof value !== "string" || !value.trim()) return {}
	try {
		const parsed = JSON.parse(value) as unknown
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as SessionMetadata) : {}
	} catch {
		return {}
	}
}

/** Core retains process-local grants, not passwords or privacy policy. */
export function unlockedSessionIds(userId: string): string[] {
	return [...(unlockedSessions.get(userId) ?? [])].filter(([, grant]) => grant.unlocked).map(([id]) => id)
}
function privacyQuery<T>(command: string, fields: Record<string, unknown> = {}, userId = currentUserId()): T {
	try {
		return conversationStateQuery("privacy", { command, userId, unlocked: unlockedSessionIds(userId), ...fields })
	} catch (cause) {
		if (cause instanceof Error && cause.message === "Session is locked") throw new SessionLockedError()
		if (
			cause instanceof Error &&
			/^Cannot read properties of (null|undefined) \(reading 'algorithm'\)$/.test(cause.message)
		)
			throw new TypeError(cause.message, { cause })
		if (cause instanceof Error && typeof (cause as Error & { historyError?: string }).historyError === "string")
			throw new ChatFileError((cause as Error & { historyError: string }).historyError, cause)
		throw cause
	}
}
export function sessionIsPrivate(row: Pick<PrivacySessionRow, "meta">): boolean {
	return privacyQuery("isPrivate", { row })
}
export function maskedSessionName(row: Pick<PrivacySessionRow, "id" | "name">): string {
	return privacyQuery("mask", { row })
}
export function publicSessionPrivacy(
	row: PrivacySessionRow,
	userId = currentUserId(),
): { private: boolean; locked: boolean; name: string } {
	return privacyQuery("summary", { row }, userId)
}
export function sessionIsLocked(row: PrivacySessionRow, userId = currentUserId(), files?: FileChatStore): boolean {
	return privacyQuery("locked", { row, directory: files?.directory ?? chatsDirectory(userId) }, userId)
}
interface PrivacyResult {
	value: boolean | "ok" | "invalid" | "not_found" | null
	grant?: boolean
}
function changePrivacy(
	command: string,
	sessionId: string,
	files: FileChatStore,
	password?: string,
	signalChange = true,
): PrivacyResult["value"] {
	const userId = currentUserId(),
		unlocked = unlockedSessionIds(userId)
	const grants = unlockedSessions.get(userId) ?? new Map<string, { unlocked: boolean }>()
	unlockedSessions.set(userId, grants)
	let slot = grants.get(sessionId) ?? { unlocked: false }
	// Explicit locks revoke before storage I/O, including when a damaged chat cannot be touched.
	if (command === "lock") {
		slot = { unlocked: false }
		grants.delete(sessionId)
	}
	const applyGrant = (result: PrivacyResult) => {
		if (grants.get(sessionId) !== slot) return
		if (result.grant !== undefined) slot.unlocked = result.grant
		if (!slot.unlocked) grants.delete(sessionId)
	}
	const prepared = privacyQuery<{ plan?: Record<string, unknown>; result: PrivacyResult }>("prepare", {
		change: command,
		sessionId,
		password,
		signalChange,
		directory: files.directory,
		unlocked,
		now: Date.now(),
	})
	if (command !== "lock" && (prepared.plan || prepared.result.grant !== undefined)) {
		slot = { unlocked: slot.unlocked }
		grants.set(sessionId, slot)
	}
	if (!prepared.plan) {
		applyGrant(prepared.result)
		return prepared.result.value
	}
	const plan = prepared.plan
	const apply = (recovering: boolean, committed?: (result: PrivacyResult) => void) =>
		mutateConversation<PrivacyResult>(
			files,
			"privacy",
			{ sessionId, plan, observed: plan.observed, recovering },
			committed,
		)
	try {
		return apply(false, applyGrant).value
	} catch (cause) {
		if (!slot.unlocked && grants.get(sessionId) === slot) grants.delete(sessionId)
		if (
			(cause instanceof GoTransportError && cause.recoverable) ||
			(cause instanceof Error && (cause as Error & { storage?: boolean }).storage)
		) {
			// Reuse the existing recovery loop and exact native plan. Background completion
			// never grants access or revokes a newer foreground unlock.
			void persistConversationState(() =>
				apply(true, (result) => {
					if (result.grant === false) applyGrant(result)
				}),
			).catch((error) =>
				console.warn("Privacy update could not complete; current conversation was preserved.", error),
			)
		}
		throw cause
	}
}
export function markSessionPrivate(sessionId: string, password: string, handle: FileChatStore = chatStore()): boolean {
	return changePrivacy("private", sessionId, handle, password) as boolean
}
export function makeSessionPublic(sessionId: string, handle: FileChatStore = chatStore()): boolean {
	return changePrivacy("public", sessionId, handle) as boolean
}
export function unlockSession(
	sessionId: string,
	password: string,
	handle: FileChatStore = chatStore(),
): "ok" | "invalid" | "not_found" {
	return changePrivacy("unlock", sessionId, handle, password) as "ok" | "invalid" | "not_found"
}
export function lockSession(sessionId: string, handle: FileChatStore = chatStore(), signalChange = true): void {
	changePrivacy("lock", sessionId, handle, undefined, signalChange)
}
