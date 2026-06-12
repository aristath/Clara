import { omit } from "@clara/shared"

export type TaskRunSource = "manual" | "scheduled" | "hook"

export interface ActiveTaskRun {
	taskId: string
	source: TaskRunSource
	runId: string
	title?: string
	startedAt: number
}

interface StoredActiveTaskRun extends ActiveTaskRun {
	abort?: AbortController
}

export class TaskAlreadyRunningError extends Error {
	constructor(readonly active: ActiveTaskRun) {
		super(`Task "${active.taskId}" is already running`)
		this.name = "TaskAlreadyRunningError"
	}
}

const activeRuns = new Map<string, StoredActiveTaskRun>()

export function acquireTaskRun(
	taskId: string,
	run: Omit<ActiveTaskRun, "taskId" | "startedAt"> & { startedAt?: number; abort?: AbortController },
): () => void {
	const active = activeRuns.get(taskId)
	if (active) throw new TaskAlreadyRunningError(publicRun(active))

	const record: StoredActiveTaskRun = {
		taskId,
		source: run.source,
		runId: run.runId,
		title: run.title,
		startedAt: run.startedAt ?? Date.now(),
		abort: run.abort,
	}
	activeRuns.set(taskId, record)

	let released = false
	return () => {
		if (released) return
		released = true
		if (activeRuns.get(taskId) === record) activeRuns.delete(taskId)
	}
}

function publicRun(record: StoredActiveTaskRun): ActiveTaskRun {
	return omit(record, "abort")
}

export function getActiveTaskRun(taskId: string): ActiveTaskRun | null {
	const active = activeRuns.get(taskId)
	return active ? publicRun(active) : null
}

export function abortActiveTaskRun(taskId: string): boolean {
	const active = activeRuns.get(taskId)
	if (!active?.abort || active.abort.signal.aborted) return false
	active.abort.abort()
	return true
}

export function listActiveTaskRuns(): ActiveTaskRun[] {
	return [...activeRuns.values()].sort((a, b) => a.startedAt - b.startedAt).map(publicRun)
}

export function taskAlreadyRunningMessage(active: ActiveTaskRun): string {
	const title = active.title ? ` (${active.title})` : ""
	return `Task "${active.taskId}" is already running from ${active.source}${title}`
}
