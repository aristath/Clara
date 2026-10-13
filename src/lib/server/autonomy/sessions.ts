import type { AutonomyKind } from "@clara/shared"
import { autonomySessionMetadata, parseAutonomySessionMetadata } from "../chat/internal-sessions"
import { GLOBAL_PLAYBOOK_USER_ID } from "../core/paths"
import { chatStore } from "../chat/file-store"
import { sanitizeUserId } from "../core/users"

export function autonomySessionId(kind: AutonomyKind, userId: string): string {
	return kind === "generic" ? "system_autonomy_generic" : `system_autonomy_user_${sanitizeUserId(userId)}`
}

export function ensureAutonomySession(
	kind: AutonomyKind,
	userId: string,
	now = Date.now(),
	handle = chatStore(),
): string {
	const ownerUserId = kind === "generic" ? GLOBAL_PLAYBOOK_USER_ID : sanitizeUserId(userId)
	const sessionId = autonomySessionId(kind, ownerUserId)
	const existing = handle.session(sessionId)
	if (existing) {
		const metadata = parseAutonomySessionMetadata(existing.meta)
		if (metadata?.system.autonomyKind !== kind || metadata.system.ownerUserId !== ownerUserId) {
			throw new Error(`Reserved autonomy session id '${sessionId}' is already in use with incompatible metadata`)
		}
		return sessionId
	}

	handle.create({
		format: 1,
		id: sessionId,
		name: kind === "generic" ? "Generic autonomy" : "User autonomy",
		name_source: "manual",
		created_at: now,
		updated_at: now,
		agent_id: null,
		archived_at: null,
		meta: autonomySessionMetadata(kind, ownerUserId) as unknown as Record<string, unknown>,
	})
	return sessionId
}
