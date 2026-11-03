import type { ChatRun } from "./run-state.ts"

// The existing live objects are kept separate from persistence/startup imports.
export const runRegistryKey = (id: string, userId: string) => `${userId}:${id}`
export const runsById = new Map<string, ChatRun>()
export const activeRunBySession = new Map<string, ChatRun>()
export function runningChatRunIds(userId: string): string[] {
	return [...runsById.values()]
		.filter((run) => run.userId === userId && run.status === "running")
		.map((run) => run.id)
}
