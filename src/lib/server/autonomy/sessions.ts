import { topicKey } from "./topics"
import type { AutonomyKind } from "@clara/shared"
import { randomUUID } from "node:crypto"
import { autonomySessionMetadata, parseAutonomySessionMetadata } from "../chat/internal-sessions"
import { GLOBAL_PLAYBOOK_USER_ID } from "../core/paths"
import { chatStore } from "../chat/file-store"
import { sanitizeUserId } from "../core/users"
import runtime from "../core/runtime-config"

export function autonomySessionId(kind: AutonomyKind, userId: string, topic?: string): string {
	if (topic !== undefined) {
		if (kind !== "generic") throw new Error("Only generic autonomy has subconscious topics")
		return `system_autonomy_topic_${topicKey(topic)}`
	}
	return kind === "generic" ? "system_autonomy_generic" : `system_autonomy_user_${sanitizeUserId(userId)}`
}

export const LONG_AUTONOMY_REST_MS = 5 * 60 * 60 * 1000
export const TOPIC_AUTONOMY_MAX_AGE_MS = runtime.autonomy.topicArchiveDays * 24 * 60 * 60 * 1000

/** Archives remain searchable, but only the unarchived conversation receives new cycles. */
export function currentAutonomySessionId(
	kind: AutonomyKind,
	userId: string,
	handle = chatStore(),
	topic?: string,
): string {
	const ownerUserId = kind === "generic" ? GLOBAL_PLAYBOOK_USER_ID : sanitizeUserId(userId)
	const active = handle.sessions().filter((session) => {
		const meta = parseAutonomySessionMetadata(session.meta)
		return (
			session.archived_at === null &&
			meta?.system.autonomyKind === kind &&
			meta.system.ownerUserId === ownerUserId &&
			meta.system.topic === topic
		)
	})
	if (active.length > 1) throw new Error("More than one active autonomy conversation exists for this scope")
	return active[0]?.id ?? autonomySessionId(kind, ownerUserId, topic)
}

export function ensureAutonomySession(
	kind: AutonomyKind,
	userId: string,
	now = Date.now(),
	handle = chatStore(),
	lastCompletedAt?: number | null,
	topic?: string,
): string {
	const ownerUserId = kind === "generic" ? GLOBAL_PLAYBOOK_USER_ID : sanitizeUserId(userId)
	const baseId = autonomySessionId(kind, ownerUserId, topic)
	const sessionId = currentAutonomySessionId(kind, ownerUserId, handle, topic)
	const existing = handle.session(sessionId)
	if (existing) {
		const metadata = parseAutonomySessionMetadata(existing.meta)
		if (
			metadata?.system.autonomyKind !== kind ||
			metadata.system.ownerUserId !== ownerUserId ||
			metadata.system.topic !== topic
		) {
			throw new Error(`Reserved autonomy session id '${sessionId}' is already in use with incompatible metadata`)
		}
		const archiveDue =
			topic !== undefined
				? now - existing.created_at >= TOPIC_AUTONOMY_MAX_AGE_MS
				: kind === "generic" &&
					lastCompletedAt != null &&
					existing.created_at <= lastCompletedAt &&
					now - lastCompletedAt > LONG_AUTONOMY_REST_MS
		if (existing.archived_at === null && !archiveDue) return sessionId
		if (existing.archived_at === null) {
			handle.update(sessionId, (chat) => {
				chat.metadata.archived_at = now
				chat.metadata.updated_at = now
			})
		}
	}

	const nextId = handle.session(baseId) ? `${baseId}_${randomUUID()}` : baseId
	handle.create({
		format: 2,
		id: nextId,
		name: topic ?? (kind === "generic" ? "Generic autonomy" : "User autonomy"),
		name_source: "manual",
		created_at: now,
		updated_at: now,
		agent_id: null,
		archived_at: null,
		meta: autonomySessionMetadata(kind, ownerUserId, topic) as unknown as Record<string, unknown>,
	})
	return nextId
}
