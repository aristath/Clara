import type { ChatContextSnapshot } from "@clara/shared"
import { compactSources } from "./compact-view.ts"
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
	const finalized = previous.filter((message) => message.state === "final")
	if (finalized.some((message) => !byId.has(message.id))) {
		removeContextSnapshot(directory, sessionId)
		return
	}
	const sources = compactSources([...finalized, ...finalized.map((message) => byId.get(message.id)!)])
	if (finalized.some((_, index) => sources[index] !== sources[index + finalized.length]))
		removeContextSnapshot(directory, sessionId)
}
