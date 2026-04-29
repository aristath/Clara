import { mkdir, appendFile } from "node:fs/promises"
import { join } from "node:path"
import { homedir } from "node:os"

const RUNS_DIR = join(homedir(), ".assistant", "runs")

export interface RunLogger {
	addEvent(event: object): void
	finish(status: "done" | "error" | "cancelled"): Promise<void>
}

export async function startRunLog(workflowId: string, workflowName: string): Promise<RunLogger> {
	const startedAt = new Date()
	const dir = join(RUNS_DIR, workflowId)
	const filename = startedAt.toISOString().replace(/[:.]/g, "-") + ".jsonl"
	const filePath = join(dir, filename)

	await mkdir(dir, { recursive: true })

	const meta = { type: "run:start", workflowId, workflowName, startedAt: startedAt.toISOString() }
	await appendFile(filePath, JSON.stringify(meta) + "\n")

	return {
		addEvent(event: object) {
			const t = Date.now() - startedAt.getTime()
			const line = JSON.stringify({ t, ...event }) + "\n"
			appendFile(filePath, line).catch(() => {})
		},

		async finish(status) {
			const finishedAt = new Date()
			const meta = {
				type: "run:finish",
				status,
				finishedAt: finishedAt.toISOString(),
				durationMs: finishedAt.getTime() - startedAt.getTime(),
			}
			await appendFile(filePath, JSON.stringify(meta) + "\n")
		},
	}
}
