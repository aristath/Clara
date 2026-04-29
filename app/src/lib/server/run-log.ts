import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { homedir } from "node:os"

const RUNS_DIR = join(homedir(), ".assistant", "runs")

interface LoggedEvent {
	t: number  // ms since run start
	[key: string]: unknown
}

interface RunLog {
	workflowId: string
	workflowName: string
	startedAt: string
	finishedAt?: string
	durationMs?: number
	status?: "done" | "error" | "cancelled"
	events: LoggedEvent[]
}

export interface RunLogger {
	addEvent(event: object): void
	finish(status: "done" | "error" | "cancelled"): Promise<void>
}

export async function startRunLog(workflowId: string, workflowName: string): Promise<RunLogger> {
	const startedAt = new Date()
	const log: RunLog = {
		workflowId,
		workflowName,
		startedAt: startedAt.toISOString(),
		events: [],
	}

	const traces = new Map<string, string>()

	return {
		addEvent(event: object) {
			const ev = event as any

			if (ev.type === "node:token") {
				traces.set(ev.id, (traces.get(ev.id) ?? "") + ev.text)
				return
			}

			const entry: LoggedEvent = { t: Date.now() - startedAt.getTime(), ...ev }

			if (ev.type === "node:complete" || ev.type === "node:error" || ev.type === "magi:output") {
				const trace = traces.get(ev.id)
				if (trace) { entry.trace = trace; traces.delete(ev.id) }
			}

			log.events.push(entry)
		},

		async finish(status) {
			const finishedAt = new Date()
			log.finishedAt = finishedAt.toISOString()
			log.durationMs = finishedAt.getTime() - startedAt.getTime()
			log.status = status

			const dir = join(RUNS_DIR, workflowId)
			await mkdir(dir, { recursive: true })

			const filename = startedAt.toISOString().replace(/[:.]/g, "-") + ".json"
			await writeFile(join(dir, filename), JSON.stringify(log, null, 2))
		},
	}
}
