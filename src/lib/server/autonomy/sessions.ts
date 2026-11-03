import type { AutonomyKind } from "@clara/shared"
import { chatStore } from "../chat/file-store"
import { sanitizeUserId } from "../core/users"
import runtime from "../core/runtime-config"
import { conversationStateQuery } from "../chat/state-engine.ts"

export function autonomySessionId(kind: AutonomyKind, userId: string, topic?: string): string {
	return conversationStateQuery("session", { command: "id", kind, userId: sanitizeUserId(userId), topic })
}
export function currentAutonomySessionId(
	kind: AutonomyKind,
	userId: string,
	handle = chatStore(),
	topic?: string,
): string {
	return conversationStateQuery("session", {
		command: "current",
		kind,
		userId: sanitizeUserId(userId),
		topic,
		directory: handle.directory,
	})
}
export function ensureAutonomySession(
	kind: AutonomyKind,
	userId: string,
	now = Date.now(),
	handle = chatStore(),
	lastCompletedAt?: number | null,
	topic?: string,
): string {
	const fields = {
		kind,
		userId: sanitizeUserId(userId),
		now,
		lastCompletedAt,
		topic,
		directory: handle.directory,
		topicArchiveDays: runtime.autonomy.topicArchiveDays,
	}
	conversationStateQuery("session", { ...fields, command: "prepare" })
	return conversationStateQuery("session", { ...fields, command: "ensure" }, () => handle.notifyNativeSessionChange())
}
