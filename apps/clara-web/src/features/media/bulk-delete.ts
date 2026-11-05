export type MediaDeleteTarget = readonly [id: string, name: string]
export interface MediaDeleteFailure {
	id: string
	name: string
	error: string
}
/** Retain healthy targets while the caller preserves damaged originals for repair. */
export function mediaDeleteTargets(value: unknown): { targets: MediaDeleteTarget[]; damaged: boolean } {
	if (!Array.isArray(value)) return { targets: [], damaged: true }
	const targets: MediaDeleteTarget[] = [],
		seen = new Set<string>()
	let damaged = false
	for (const item of value) {
		if (!Array.isArray(item) || typeof item[0] !== "string" || !item[0].trim() || typeof item[1] !== "string") {
			damaged = true
			continue
		}
		if (!seen.has(item[0])) {
			targets.push([item[0], item[1] || item[0]])
			seen.add(item[0])
		}
	}
	return { targets, damaged }
}
/** Dispatch each immutable target once. Only a successful delete or authoritative 404 proves removal. */
export async function deleteMediaSelection(
	files: readonly MediaDeleteTarget[],
	remove: (id: string) => Promise<unknown>,
	onProgress: (completed: number, id: string, removed: boolean) => void,
	signal?: AbortSignal,
): Promise<{ failures: MediaDeleteFailure[]; deleted: number; total: number }> {
	const targets = mediaDeleteTargets(files).targets,
		failures: MediaDeleteFailure[] = []
	for (const [index, [id, name]] of targets.entries()) {
		if (signal?.aborted) {
			failures.push(
				...targets
					.slice(index)
					.map(([id, name]) => ({ id, name, error: "Deletion interrupted. Retry the remaining files." })),
			)
			break
		}
		let removed = false
		try {
			await remove(id)
			removed = true
		} catch (error) {
			if (error && typeof error === "object" && "status" in error && Number(error.status) === 404) removed = true
			else failures.push({ id, name, error: error instanceof Error ? error.message : String(error) })
		}
		onProgress(index + 1, id, removed)
	}
	return { failures, deleted: targets.length - failures.length, total: targets.length }
}
