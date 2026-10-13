import type { AutonomyKind } from "@clara/shared"
import { autonomySessionMetadata, parseAutonomySessionMetadata } from "../chat/internal-sessions"
import { GLOBAL_PLAYBOOK_USER_ID } from "../core/paths"
import { getSessionsHandle } from "../core/user-db"
import { sanitizeUserId } from "../core/users"

export function autonomySessionId(kind: AutonomyKind, userId: string): string {
	return kind === "generic" ? "system_autonomy_generic" : `system_autonomy_user_${sanitizeUserId(userId)}`
}

export function ensureAutonomySession(
	kind: AutonomyKind,
	userId: string,
	now = Date.now(),
	handle = getSessionsHandle(),
): string {
	const ownerUserId = kind === "generic" ? GLOBAL_PLAYBOOK_USER_ID : sanitizeUserId(userId)
	const sessionId = autonomySessionId(kind, ownerUserId)
	const existing = handle.stmts.getSession.get(sessionId) as { meta?: string | null } | undefined
	if (existing) {
		const metadata = parseAutonomySessionMetadata(existing.meta)
		if (metadata?.system.autonomyKind !== kind || metadata.system.ownerUserId !== ownerUserId) {
			throw new Error(`Reserved autonomy session id '${sessionId}' is already in use with incompatible metadata`)
		}
		return sessionId
	}

	handle.db.transaction(() => {
		handle.stmts.insertSession.run(
			sessionId,
			kind === "generic" ? "Generic autonomy" : "User autonomy",
			now,
			now,
			null,
		)
		handle.stmts.updateSessionMeta.run(JSON.stringify(autonomySessionMetadata(kind, ownerUserId)), now, sessionId)
	})()
	return sessionId
}
