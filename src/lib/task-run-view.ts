import type { ExecutionEvent } from "$lib/types/task-execution"
import { formatLocalDateTime } from "$lib/local-datetime"

export type TaskRunStatus = "idle" | "running" | "done" | "error" | "cancelled"

export type TaskLiveStreamEvent =
	| ExecutionEvent
	| { type: "error"; error: string }
	| { type: "live-stream:truncated"; dropped: number }

export interface TaskRunViewState {
	status: TaskRunStatus
	error: string
	log: string[]
	liveOutput: string
}

export interface TaskRunViewEffect {
	magiOutput?: {
		stepId: string
		label: string
		output: string
		timestamp: string
	}
}

export function initialTaskRunViewState(status: TaskRunStatus = "idle"): TaskRunViewState {
	return {
		status,
		error: "",
		log: [],
		liveOutput: "",
	}
}

export function parseTaskRunStreamLine(rawLine: string): TaskLiveStreamEvent | null {
	const line = rawLine.replace(/\r$/, "")
	if (!line.startsWith("data: ")) return null
	try {
		return JSON.parse(line.slice(6)) as TaskLiveStreamEvent
	} catch {
		return null
	}
}

export function applyTaskRunEvent(
	state: TaskRunViewState,
	event: TaskLiveStreamEvent,
	nowText = formatLocalDateTime(),
): { state: TaskRunViewState; effect?: TaskRunViewEffect } {
	const next: TaskRunViewState = {
		status: state.status,
		error: state.error,
		log: state.log,
		liveOutput: state.liveOutput,
	}
	const append = (line: string) => {
		next.log = [...next.log, line]
	}

	switch (event.type) {
		case "live-stream:truncated":
			append(`! ${event.dropped} earlier event${event.dropped === 1 ? "" : "s"} dropped before reconnect`)
			break
		case "node:start":
			append(`> ${event.label}`)
			next.liveOutput = ""
			break
		case "node:waiting":
			append(`... ${event.label}: ${event.reason === "work_queue" ? "queued" : "waiting for agent idle"}`)
			break
			case "node:token":
				next.liveOutput += event.text
				break
			case "node:reset":
				next.liveOutput = ""
				break
			case "node:complete":
				append(`✓ ${event.label}`)
				break
		case "node:warn":
			append(`! ${event.label}: ${event.warning}`)
			break
		case "node:error":
			append(`✗ ${event.label}`)
			next.error = event.error
			break
		case "magi:output":
			return {
				state: next,
				effect: {
					magiOutput: {
						stepId: event.id,
						label: event.label,
						output: event.output,
						timestamp: nowText,
					},
				},
			}
		case "done":
			next.status = next.error ? "error" : "done"
			append("-- done --")
			break
		case "cancelled":
			next.status = "cancelled"
			next.error = ""
			append("-- cancelled --")
			break
		case "error":
			next.status = "error"
			next.error = event.error
			break
		case "node:skip":
			append(`- ${event.label}`)
			break
	}

	return { state: next }
}
