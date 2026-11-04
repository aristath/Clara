import { parseWorkerSessionMetadata } from "./internal-sessions.ts"
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto"
import { chatStore, type FileChatStore } from "./file-store.ts"
import { currentUserId } from "../core/users.ts"
import { SYSTEM_NOTIFICATIONS_SESSION_ID } from "../notifications/constants.ts"

interface PasswordVerifier {
	algorithm: "scrypt"
	version: 1
	salt: string
	hash: string
	parameters: {
		N: number
		r: number
		p: number
		keyLength: number
	}
}

interface PrivacyMetadata {
	private: true
	password: PasswordVerifier
}

export interface SessionMetadata {
	privacy?: PrivacyMetadata
	[key: string]: unknown
}

export interface PrivacySessionRow {
	id: string
	name: string
	meta?: string | null
}

const unlockedSessions = new Map<string, Set<string>>()
const SCRYPT_PARAMETERS = { N: 16_384, r: 8, p: 1, keyLength: 64 } as const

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

export function sessionIsPrivate(row: Pick<PrivacySessionRow, "meta">): boolean {
	return parseSessionMetadata(row.meta).privacy?.private === true
}

/** Trusted process-local grants for native read-only projections. */
export function unlockedSessionIds(userId: string): string[] {
	return [...(unlockedSessions.get(userId) ?? [])]
}

export function sessionIsUnlocked(sessionId: string, userId = currentUserId()): boolean {
	return unlockedSessions.get(userId)?.has(sessionId) === true
}

export function sessionIsLocked(row: PrivacySessionRow, userId = currentUserId(), files?: FileChatStore): boolean {
	const visited = new Set<string>()
	for (let current = row; ;) {
		if (visited.has(current.id)) return true
		visited.add(current.id)
		if (sessionIsPrivate(current) && !sessionIsUnlocked(current.id, userId)) return true
		const worker = parseWorkerSessionMetadata(current.meta)
		if (!worker) return false
		if (worker.system.ownerUserId !== userId) return true
		if (!worker.system.parentSessionId) return false
		const parent = (files ?? chatStore(userId)).session(worker.system.parentSessionId)
		if (!parent) return true
		current = parent
	}
}

export function maskedSessionName(row: Pick<PrivacySessionRow, "id" | "name">): string {
	return createHash("sha256").update(`${row.id}:${row.name}`).digest("hex")
}

export function publicSessionPrivacy(row: PrivacySessionRow, userId = currentUserId()) {
	const isPrivate = sessionIsPrivate(row)
	const locked = isPrivate && !sessionIsUnlocked(row.id, userId)
	return {
		private: isPrivate,
		locked,
		name: locked ? maskedSessionName(row) : row.name,
	}
}

export function markSessionPrivate(sessionId: string, password: string, handle: FileChatStore = chatStore()): boolean {
	if (sessionId === SYSTEM_NOTIFICATIONS_SESSION_ID) return false
	if (!password) throw new Error("Password is required")
	const row = handle.session(sessionId)
	if (!row) return false
	if (sessionIsLocked(row)) throw new SessionLockedError()
	const salt = randomBytes(16).toString("base64url")
	const metadata = parseSessionMetadata(row.meta)
	metadata.privacy = {
		private: true,
		password: {
			algorithm: "scrypt",
			version: 1,
			salt,
			hash: derivePasswordHash(password, salt),
			parameters: SCRYPT_PARAMETERS,
		},
	}
	handle.update(sessionId, (chat) => {
		chat.metadata.meta = metadata
		chat.metadata.updated_at = Date.now()
	})
	lockSession(sessionId, handle, false)
	return true
}

export function unlockSession(
	sessionId: string,
	password: string,
	handle: FileChatStore = chatStore(),
): "ok" | "invalid" | "not_found" {
	if (sessionId === SYSTEM_NOTIFICATIONS_SESSION_ID) return "not_found"
	const row = handle.session(sessionId)
	if (!row) return "not_found"
	const privacy = parseSessionMetadata(row.meta).privacy
	if (!privacy?.private) return "ok"
	if (!verifyPassword(password, privacy.password)) return "invalid"
	const set = unlockedSet()
	if (!set.has(sessionId)) {
		set.add(sessionId)
		handle.update(sessionId, (chat) => {
			chat.metadata.updated_at = Math.max(Date.now(), chat.metadata.updated_at + 1)
		})
	}
	return "ok"
}

export function lockSession(sessionId: string, handle: FileChatStore = chatStore(), signalChange = true): void {
	const changed = unlockedSet().delete(sessionId)
	if (changed && signalChange)
		handle.update(sessionId, (chat) => {
			chat.metadata.updated_at = Math.max(Date.now(), chat.metadata.updated_at + 1)
		})
}

export function makeSessionPublic(sessionId: string, handle: FileChatStore = chatStore()): boolean {
	if (sessionId === SYSTEM_NOTIFICATIONS_SESSION_ID) return false
	const row = handle.session(sessionId)
	if (!row) return false
	if (sessionIsLocked(row)) throw new SessionLockedError()
	const metadata = parseSessionMetadata(row.meta)
	delete metadata.privacy
	handle.update(sessionId, (chat) => {
		chat.metadata.meta = metadata
		chat.metadata.updated_at = Date.now()
	})
	lockSession(sessionId, handle, false)
	return true
}

function unlockedSet(): Set<string> {
	const userId = currentUserId()
	let set = unlockedSessions.get(userId)
	if (!set) {
		set = new Set()
		unlockedSessions.set(userId, set)
	}
	return set
}

function derivePasswordHash(password: string, salt: string): string {
	return scryptSync(password, salt, SCRYPT_PARAMETERS.keyLength, SCRYPT_PARAMETERS).toString("base64url")
}

function verifyPassword(password: string, verifier: PasswordVerifier): boolean {
	if (
		verifier.algorithm !== "scrypt" ||
		verifier.version !== 1 ||
		!verifier.salt ||
		!verifier.hash ||
		verifier.parameters?.N !== SCRYPT_PARAMETERS.N ||
		verifier.parameters.r !== SCRYPT_PARAMETERS.r ||
		verifier.parameters.p !== SCRYPT_PARAMETERS.p ||
		verifier.parameters.keyLength !== SCRYPT_PARAMETERS.keyLength
	) {
		return false
	}
	let expected: Buffer
	try {
		expected = Buffer.from(verifier.hash, "base64url")
	} catch {
		return false
	}
	if (expected.length !== verifier.parameters.keyLength) return false
	try {
		const actual = scryptSync(password, verifier.salt, expected.length, verifier.parameters)
		return timingSafeEqual(expected, actual)
	} catch {
		return false
	}
}
