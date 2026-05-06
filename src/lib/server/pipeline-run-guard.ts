export type PipelineRunSource = "manual" | "scheduled" | "hook"

export interface ActivePipelineRun {
	pipelineId: string
	source: PipelineRunSource
	runId: string
	title?: string
	startedAt: number
}

export class PipelineAlreadyRunningError extends Error {
	constructor(readonly active: ActivePipelineRun) {
		super(`Pipeline "${active.pipelineId}" is already running`)
		this.name = "PipelineAlreadyRunningError"
	}
}

const activeRuns = new Map<string, ActivePipelineRun>()

export function acquirePipelineRun(
	pipelineId: string,
	run: Omit<ActivePipelineRun, "pipelineId" | "startedAt"> & { startedAt?: number },
): () => void {
	const active = activeRuns.get(pipelineId)
	if (active) throw new PipelineAlreadyRunningError(active)

	const record: ActivePipelineRun = {
		pipelineId,
		source: run.source,
		runId: run.runId,
		title: run.title,
		startedAt: run.startedAt ?? Date.now(),
	}
	activeRuns.set(pipelineId, record)

	let released = false
	return () => {
		if (released) return
		released = true
		if (activeRuns.get(pipelineId) === record) activeRuns.delete(pipelineId)
	}
}

export function getActivePipelineRun(pipelineId: string): ActivePipelineRun | null {
	return activeRuns.get(pipelineId) ?? null
}

export function listActivePipelineRuns(): ActivePipelineRun[] {
	return [...activeRuns.values()].sort((a, b) => a.startedAt - b.startedAt)
}

export function pipelineAlreadyRunningMessage(active: ActivePipelineRun): string {
	const title = active.title ? ` (${active.title})` : ""
	return `Pipeline "${active.pipelineId}" is already running from ${active.source}${title}`
}
