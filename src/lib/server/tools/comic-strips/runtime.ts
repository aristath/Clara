import { ComicCoordinator } from "./coordinator"
import { compileComic, inspectComicAsset, publishComic, resolveComicReferences } from "./media"
import type { ToolJobStore, ToolJob } from "../jobs/store"
import { terminalJobStatuses } from "../jobs/store"

export function comicCoordinator(store: ToolJobStore) {
	return new ComicCoordinator(store, {
		compile: compileComic,
		resolve: resolveComicReferences,
		inspect: inspectComicAsset,
		publish: publishComic,
	})
}
export async function cancelComic(job: ToolJob) {
	const { getToolJobExecutor } = await import("../jobs/service")
	const executor = getToolJobExecutor()
	await Promise.allSettled(
		executor.store
			.children(job.id)
			.filter((child) => !terminalJobStatuses.includes(child.status))
			.map((child) => executor.cancel(child.id)),
	)
}
