import type { PlaybookFiles } from "./files"
import { queuePath, runPath } from "./records"

export const PLAYBOOK_RETENTION_MS = 24 * 60 * 60 * 1000

/** Linked queues, parents and children expire only after every member is finished and a day old. */
export function prunePlaybookHistory(files: PlaybookFiles, protectedRunIds: ReadonlySet<string>, now = Date.now()) {
	files.assertAdmissionSafe()
	const records = new Map<string, { meta: Record<string, unknown>; links: Set<string>; expired: boolean }>()
	for (const kind of ["queue", "runs"] as const)
		for (const meta of files.metadata(kind)) {
			const path = kind === "queue" ? queuePath(String(meta.id)) : runPath(String(meta.id))
			const terminal = (
				kind === "queue" ? ["done", "error", "cancelled"] : ["succeeded", "failed", "cancelled", "interrupted"]
			).includes(String(meta.status))
			const finished = kind === "queue" ? meta.finishedAt : meta.completedAt
			const timestamp =
				typeof finished === "number" ? Math.max(finished, Number(meta.updatedAt)) : Number(meta.updatedAt)
			records.set(path, {
				meta,
				links: new Set(),
				expired:
					terminal &&
					Number.isFinite(timestamp) &&
					timestamp <= now - PLAYBOOK_RETENTION_MS &&
					!protectedRunIds.has(String(meta.id)),
			})
		}
	const link = (a: string, b: string) => {
		if (!records.has(a) || !records.has(b)) return
		records.get(a)!.links.add(b)
		records.get(b)!.links.add(a)
	}
	for (const [path, record] of records) {
		if (!path.startsWith("runs/")) continue
		// Queue and run usually share an ID; explicit linkage also covers older records.
		link(path, queuePath(String(record.meta.id)))
		if (typeof record.meta.workItemId === "string") link(path, queuePath(record.meta.workItemId))
		for (const name of files.entries(path + "/events")) {
			const event = files.read<{ eventType: string; payload?: { runId?: unknown } }>(path + "/events/" + name)!
			if (event.eventType === "child_run" && typeof event.payload?.runId === "string")
				link(path, runPath(event.payload.runId))
		}
	}
	const retained = [...records].filter(([, record]) => !record.expired).map(([path]) => path)
	const seen = new Set(retained)
	for (const current of retained)
		for (const path of records.get(current)!.links)
			if (!seen.has(path)) {
				seen.add(path)
				retained.push(path)
			}
	const expired = [...records.keys()].filter((path) => !seen.has(path))
	files.removeCompletedRecords(expired)
	return expired.length
}
