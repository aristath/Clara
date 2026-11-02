import type { AutonomyKind } from "@clara/shared"
import { chatStore } from "../chat/file-store"
import { sanitizeUserId } from "../core/users"
import runtime from "../core/runtime-config"
import { autonomyQuery } from "./engine"

export function autonomySessionId(kind: AutonomyKind, userId: string, topic?: string): string {
	return autonomyQuery("session", { command: "id", kind, userId: sanitizeUserId(userId), topic })
}
export function currentAutonomySessionId(
	kind: AutonomyKind,
	userId: string,
	handle = chatStore(),
	topic?: string,
): string {
	return autonomyQuery("session", {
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
	autonomyQuery("session", { ...fields, command: "prepare" })
	return autonomyQuery("session", { ...fields, command: "ensure" }, () => handle.notifyNativeSessionChange())
}
