import { writeFileSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"
import { randomUUID } from "node:crypto"

const LOG_DIR = join(homedir(), ".assistant", "run-logs")
const MAX_FILE_CHARS = 128_000  // ≈ 32k tokens

const SEP = "=".repeat(80)

export interface StepLogFields {
	eventType: string
	stepId?: string
	stepLabel?: string
	loopPath?: string
	toolName?: string
	content?: string
}

export type StepLogFn = (eventType: string, toolName?: string, content?: string) => void

export interface RunLogger {
	runId: string
	log(fields: StepLogFields): void
	finish(status: "done" | "error" | "cancelled"): void
}

export function startRunLog(workflowId: string, workflowName: string): RunLogger {
	const runId = randomUUID()
	const runDir = join(LOG_DIR, runId)
	mkdirSync(runDir, { recursive: true })

	let fileIndex = 1
	let currentChars = 0

	function currentPath() {
		return join(runDir, `${String(fileIndex).padStart(3, "0")}.log`)
	}

	function write(text: string) {
		if (currentChars > 0 && currentChars + text.length > MAX_FILE_CHARS) {
			fileIndex++
			currentChars = 0
		}
		writeFileSync(currentPath(), text, { flag: "a", encoding: "utf-8" })
		currentChars += text.length
	}

	function log(fields: StepLogFields) {
		const { eventType, stepId, stepLabel, loopPath, toolName, content } = fields
		const ts = new Date().toISOString()

		let entry = `${SEP}\n${ts} | ${eventType}`
		if (toolName)  entry += ` | tool: ${toolName}`
		entry += "\n"
		if (stepId)    entry += `step:  ${stepId}\n`
		if (stepLabel) entry += `label: ${stepLabel}\n`
		if (loopPath)  entry += `loop:  ${loopPath}\n`
		if (content)   entry += `---\n${content}\n`
		entry += `${SEP}\n\n`

		write(entry)
	}

	log({ eventType: "run_start", content: `workflow: ${workflowId}\nname:     ${workflowName}\nrun_id:   ${runId}` })

	return {
		runId,
		log,
		finish(status) {
			const eventType = status === "done" ? "run_end" : status === "error" ? "run_error" : "run_cancelled"
			log({ eventType })
		},
	}
}
