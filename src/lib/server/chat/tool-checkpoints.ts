import { chatsDirectory } from "./file-store.ts"
import { toolResultQuery } from "./tool-results-engine.ts"
import type { ToolJobStore } from "../tools/jobs/store.ts"
import type { ToolResult } from "../tools/types.ts"
import { MODEL_RESULT_BYTES } from "../tools/result-context.ts"

export function pruneToolCheckpoints(db: ToolJobStore, root = chatsDirectory()): void {
	toolResultQuery("checkpoint-prune", { directory: root }, db)
}
export function createToolCheckpoint(db: ToolJobStore, ids: string[], sessionId: string, userId: string): string {
	return toolResultQuery("checkpoint-create", { ids, sessionId, userId, directory: chatsDirectory(userId) }, db)
}
export function checkpointPage(
	db: ToolJobStore,
	id: string,
	sessionId: string,
	offset = 0,
	budget = MODEL_RESULT_BYTES,
): Record<string, unknown> {
	return toolResultQuery("checkpoint-page", { id, sessionId, offset, budget }, db)
}
export function reuseAcceptedToolJob(
	db: ToolJobStore,
	ids: string[],
	sessionId: string,
	userId: string,
	name: string,
	args: Record<string, unknown>,
): ToolResult | undefined {
	return toolResultQuery<ToolResult | null>("reuse", { ids, sessionId, userId, name, args }, db) ?? undefined
}
export function checkpointMessage(db: ToolJobStore, id: string, sessionId: string, budget: number): string {
	return toolResultQuery("checkpoint-message", { id, sessionId, budget }, db)
}
export function combineToolCheckpoints(db: ToolJobStore, ids: string[], sessionId: string, userId: string): string {
	return toolResultQuery("checkpoint-combine", { ids, sessionId, userId }, db)
}
export function acknowledgeToolCheckpoints(db: ToolJobStore, sessionId: string, contents: string[]): void {
	toolResultQuery("checkpoint-ack", { sessionId, contents }, db)
}
