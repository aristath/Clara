import type { PlaybookFiles } from "./files"

export const PLAYBOOK_RETENTION_MS = 24 * 60 * 60 * 1000

export function prunePlaybookHistory(
	files: PlaybookFiles,
	protectedRunIds: ReadonlySet<string>,
	now = Date.now(),
): number {
	return files.call("prune", [[...protectedRunIds], now])
}
