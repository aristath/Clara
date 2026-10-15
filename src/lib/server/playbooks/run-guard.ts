import { omit } from "@clara/shared"

type PlaybookRunSource = "manual" | "queued" | "hook"

export interface ActivePlaybookRun {
	playbookId: string
	source: PlaybookRunSource
	runId: string
	title?: string
	startedAt: number
}

interface StoredActivePlaybookRun extends ActivePlaybookRun {
	abort?: AbortController
}

export class PlaybookAlreadyRunningError extends Error {
	constructor(readonly active: ActivePlaybookRun) {
		super(`Playbook "${active.playbookId}" is already running`)
		this.name = "PlaybookAlreadyRunningError"
	}
}

const activeRuns = new Map<string, StoredActivePlaybookRun>()

export function acquirePlaybookRun(
	playbookId: string,
	run: Omit<ActivePlaybookRun, "playbookId" | "startedAt"> & { startedAt?: number; abort?: AbortController },
): () => void {
	const active = activeRuns.get(playbookId)
	if (active) throw new PlaybookAlreadyRunningError(publicRun(active))

	const record: StoredActivePlaybookRun = {
		playbookId,
		source: run.source,
		runId: run.runId,
		title: run.title,
		startedAt: run.startedAt ?? Date.now(),
		abort: run.abort,
	}
	activeRuns.set(playbookId, record)

	let released = false
	return () => {
		if (released) return
		released = true
		if (activeRuns.get(playbookId) === record) activeRuns.delete(playbookId)
	}
}

function publicRun(record: StoredActivePlaybookRun): ActivePlaybookRun {
	return omit(record, "abort")
}

export function getActivePlaybookRun(playbookId: string): ActivePlaybookRun | null {
	const active = activeRuns.get(playbookId)
	return active ? publicRun(active) : null
}

export function abortActivePlaybookRun(playbookId: string, reason?: unknown): boolean {
	const active = activeRuns.get(playbookId)
	if (!active?.abort || active.abort.signal.aborted) return false
	active.abort.abort(reason)
	return true
}

export function listActivePlaybookRuns(): ActivePlaybookRun[] {
	return [...activeRuns.values()].sort((a, b) => a.startedAt - b.startedAt).map(publicRun)
}

export function playbookAlreadyRunningMessage(active: ActivePlaybookRun): string {
	const title = active.title ? ` (${active.title})` : ""
	return `Playbook "${active.playbookId}" is already running from ${active.source}${title}`
}
