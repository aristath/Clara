export type TaskRunSource = "manual" | "scheduled" | "hook"

export interface ActiveTaskRun {
	taskId: string
	source: TaskRunSource
	runId: string
	title?: string
	startedAt: number
}

export class TaskAlreadyRunningError extends Error {
	constructor(readonly active: ActiveTaskRun) {
		super(`Task "${active.taskId}" is already running`)
		this.name = "TaskAlreadyRunningError"
	}
}

const activeRuns = new Map<string, ActiveTaskRun>()

export function acquireTaskRun(
	taskId: string,
	run: Omit<ActiveTaskRun, "taskId" | "startedAt"> & { startedAt?: number },
): () => void {
	const active = activeRuns.get(taskId)
	if (active) throw new TaskAlreadyRunningError(active)

	const record: ActiveTaskRun = {
		taskId,
		source: run.source,
		runId: run.runId,
		title: run.title,
		startedAt: run.startedAt ?? Date.now(),
	}
	activeRuns.set(taskId, record)

	let released = false
	return () => {
		if (released) return
		released = true
		if (activeRuns.get(taskId) === record) activeRuns.delete(taskId)
	}
}

export function getActiveTaskRun(taskId: string): ActiveTaskRun | null {
	return activeRuns.get(taskId) ?? null
}

export function listActiveTaskRuns(): ActiveTaskRun[] {
	return [...activeRuns.values()].sort((a, b) => a.startedAt - b.startedAt)
}

export function taskAlreadyRunningMessage(active: ActiveTaskRun): string {
	const title = active.title ? ` (${active.title})` : ""
	return `Task "${active.taskId}" is already running from ${active.source}${title}`
}
