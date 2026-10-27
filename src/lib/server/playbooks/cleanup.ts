import { existsSync, readdirSync } from "node:fs"
import { join } from "node:path"
import { CLARA_DIR, USERS_DIR } from "../core/paths"
import { getToolJobStore } from "../tools/jobs/runtime-store"
import { playbookFiles } from "./runtime-files/files"
import { prunePlaybookHistory } from "./runtime-files/retention"

const CLEANUP_INTERVAL_MS = 5 * 60 * 1000
let timer: ReturnType<typeof setInterval> | undefined
let stopped = false

export function cleanupPlaybookHistory(now = Date.now()): number {
	const protectedIds = new Set<string>()
	if (existsSync(USERS_DIR))
		for (const user of readdirSync(USERS_DIR, { withFileTypes: true })) {
			if (!user.isDirectory()) continue
			const store = getToolJobStore(user.name)
			store.files.requireInventory()
			for (const job of store.files.list(["queued", "running", "pending"])) {
				for (const id of [job.id, job.owner.runId, job.owner.parentJobId, ...(job.callOutcomeIds ?? [])])
					if (id) protectedIds.add(id)
			}
			store.files.requireInventory()
		}
	return prunePlaybookHistory(playbookFiles(join(CLARA_DIR, "playbook-runtime")), protectedIds, now)
}

export function startPlaybookCleanup(): void {
	if (timer || stopped) return
	const tick = () => {
		try {
			cleanupPlaybookHistory()
		} catch (error) {
			console.warn("Playbook history cleanup deferred:", error)
		}
	}
	// Startup recovery gets the first turn; later passes also retry incomplete deletion.
	timer = setInterval(tick, CLEANUP_INTERVAL_MS)
	timer.unref()
	tick()
}

export function stopPlaybookCleanup(): void {
	stopped = true
	if (timer) clearInterval(timer)
	timer = undefined
}
