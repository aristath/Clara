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

	return {
		addEvent(event: object) {
			const ev = event as any
			if (ev.type === "node:token") return  // skip raw stream chunks
			log.events.push({ t: Date.now() - startedAt.getTime(), ...ev })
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
