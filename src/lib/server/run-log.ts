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
	runDir: string
	log(fields: StepLogFields): void
	stepLogPath(stepId: string, loopPath?: string): string
	finish(status: "done" | "error" | "cancelled"): void
}

interface StepState {
	dir: string
	fileIndex: number
	currentChars: number
}

/**
 * Writes per-step log files under <LOG_DIR>/<runId>/<stepKey>/NNN.log where
 * `stepKey` mirrors the workflow tree position (e.g. `research-securities[0]/
 * find-articles`). The runDir and any step subdirs are created lazily on
 * first write — if no step has retrospection enabled, no files are produced.
 *
 * Logs only get written when the executor actually calls `log()` for that
 * step. Gating is the caller's responsibility (the executor wraps logFn into
 * a no-op when `step.retrospective` is falsy).
 */
export function startRunLog(workflowId: string, workflowName: string): RunLogger {
	const runId = randomUUID()
	const runDir = join(LOG_DIR, runId)

	const states = new Map<string, StepState>()
	let runDirCreated = false
	let metaWritten = false

	function ensureRunDir() {
		if (runDirCreated) return
		mkdirSync(runDir, { recursive: true })
		runDirCreated = true
	}

	function writeMetaIfNeeded(extras: Record<string, unknown> = {}) {
		ensureRunDir()
		writeFileSync(
			join(runDir, "meta.json"),
			JSON.stringify(
				{
					runId,
					workflowId,
					workflowName,
					startedAt: new Date(started).toISOString(),
					...extras,
				},
				null,
				2,
			),
		)
		metaWritten = true
	}

	const started = Date.now()

	function stepKey(stepId: string, loopPath?: string): string {
		return loopPath ? `${loopPath}/${stepId}` : stepId
	}

	function getOrCreateState(key: string): StepState {
		let state = states.get(key)
		if (!state) {
			ensureRunDir()
			if (!metaWritten) writeMetaIfNeeded()
			const dir = join(runDir, key)
			mkdirSync(dir, { recursive: true })
			state = { dir, fileIndex: 1, currentChars: 0 }
			states.set(key, state)
		}
		return state
	}

	function currentPath(state: StepState): string {
		return join(state.dir, `${String(state.fileIndex).padStart(3, "0")}.log`)
	}

	function write(key: string, text: string) {
		const state = getOrCreateState(key)
		if (state.currentChars > 0 && state.currentChars + text.length > MAX_FILE_CHARS) {
			state.fileIndex++
			state.currentChars = 0
		}
		writeFileSync(currentPath(state), text, { flag: "a", encoding: "utf-8" })
		state.currentChars += text.length
	}

	function log(fields: StepLogFields) {
		const { eventType, stepId, stepLabel, loopPath, toolName, content } = fields
		// Run-level events (no stepId) get dropped — they belong in meta.json.
		if (!stepId) return

		const key = stepKey(stepId, loopPath)
		const ts = new Date().toISOString()

		let entry = `${SEP}\n${ts} | ${eventType}`
		if (toolName)  entry += ` | tool: ${toolName}`
		entry += "\n"
		entry += `step:  ${stepId}\n`
		if (stepLabel) entry += `label: ${stepLabel}\n`
		if (loopPath)  entry += `loop:  ${loopPath}\n`
		if (content)   entry += `---\n${content}\n`
		entry += `${SEP}\n\n`

		write(key, entry)
	}

	function stepLogPath(stepId: string, loopPath?: string): string {
		return join(runDir, stepKey(stepId, loopPath))
	}

	function finish(status: "done" | "error" | "cancelled") {
		// Only persist meta if anything was logged — otherwise the run leaves
		// no trace, which is the deliberate behaviour for runs with no
		// retrospect-enabled steps.
		if (!runDirCreated) return
		writeMetaIfNeeded({ status, finishedAt: new Date().toISOString() })
	}

	return { runId, runDir, log, stepLogPath, finish }
}
