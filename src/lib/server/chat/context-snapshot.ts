import type { ChatContextSnapshot } from "@clara/shared"
import { compactSource } from "./compact-view.ts"
import type { FileChatMessage } from "./markdown"

const snapshots = new Map<string, ChatContextSnapshot>()
const key = (directory: string, sessionId: string) => `${directory}/${sessionId}`
/** Actual model requests are transient inspection data, never another archive. */
export function saveContextSnapshot(directory: string, sessionId: string, snapshot: ChatContextSnapshot): void {
	snapshots.set(key(directory, sessionId), structuredClone(snapshot))
}
export function readContextSnapshot(directory: string, sessionId: string): ChatContextSnapshot | null {
	return structuredClone(snapshots.get(key(directory, sessionId)) ?? null)
}
export function removeContextSnapshot(directory: string, sessionId: string): void {
	snapshots.delete(key(directory, sessionId))
}

/** Appending messages keeps the historical snapshot; deleting/editing final text invalidates it. */
export function invalidateContextSnapshot(
	directory: string,
	sessionId: string,
	previous: FileChatMessage[],
	current: FileChatMessage[],
): void {
	if (!snapshots.has(key(directory, sessionId))) return
	const byId = new Map(current.map((m) => [m.id, m]))
	if (
		previous.some(
			(old) =>
				old.state === "final" && (!byId.has(old.id) || compactSource(old) !== compactSource(byId.get(old.id)!)),
		)
	)
		removeContextSnapshot(directory, sessionId)
}
