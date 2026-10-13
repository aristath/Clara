import { readdir, readFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join, relative, sep } from "node:path"
import { getPlaybook } from "./definitions"
import { enqueuePlaybookRun } from "./queue"

const DEFAULT_RUN_LOG_ROOT = join(homedir(), ".clara", "run-logs")

interface PostRunHookOptions {
	logRoot?: string
}

interface StepLogInput extends Record<string, string> {
	run_id: string
	step_id: string
	step_label: string
	step_path: string
	step_log_path: string
}

/**
 * Run the configured post-run hook playbook once per completed step log. Errors are
 * logged but never propagated because hooks must not change the parent run
 * result.
 */
export async function fireHook(
	hookPlaybookId: string,
	triggerRunId: string,
	options: PostRunHookOptions = {},
): Promise<void> {
	try {
		const hookPlaybook = getPlaybook(hookPlaybookId)
		if (!hookPlaybook) return
		const steps = await collectStepLogInputs(triggerRunId, options.logRoot ?? DEFAULT_RUN_LOG_ROOT)
		for (const step of steps) {
			await enqueuePlaybookRun({
				playbook: hookPlaybook.id,
				title: `Post-run hook: ${hookPlaybook.name} / ${step.step_path}`,
				inputs: step,
				dedupeKey: `post-run-hook:${hookPlaybook.id}:${triggerRunId}:${step.step_path}`,
			})
		}
	} catch (err: unknown) {
		const msg = err instanceof Error ? err.message : String(err)
		console.error("Post-run hook failed:", msg)
	}
}

async function collectStepLogInputs(runId: string, logRoot: string): Promise<StepLogInput[]> {
	const runDir = join(logRoot, runId)
	const stepDirs = await listStepLogDirs(runDir)
	const inputs: StepLogInput[] = []
	for (const dir of stepDirs) {
		const stepPath = relative(runDir, dir).split(sep).join("/")
		const meta = await readStepLogMeta(dir)
		const fallbackStepId = stepPath.split("/").at(-1) ?? stepPath
		inputs.push({
			run_id: runId,
			step_id: meta.stepId || fallbackStepId,
			step_label: meta.stepLabel || meta.stepId || fallbackStepId,
			step_path: stepPath,
			step_log_path: dir,
		})
	}
	return inputs
}

async function listStepLogDirs(root: string): Promise<string[]> {
	const found: string[] = []
	async function visit(dir: string): Promise<void> {
		let entries
		try {
			entries = await readdir(dir, { withFileTypes: true, encoding: "utf8" })
		} catch (err) {
			if (!isMissingPathError(err)) throw err
			return
		}
		if (entries.some((entry) => entry.isFile() && entry.name.endsWith(".log"))) {
			found.push(dir)
		}
		for (const entry of entries) {
			if (entry.isDirectory()) await visit(join(dir, entry.name))
		}
	}
	await visit(root)
	return found.sort((a, b) => a.localeCompare(b))
}

async function readStepLogMeta(dir: string): Promise<{ stepId: string; stepLabel: string }> {
	try {
		const logs = (await readdir(dir, { withFileTypes: true, encoding: "utf8" }))
			.filter((entry) => entry.isFile() && entry.name.endsWith(".log"))
			.map((entry) => entry.name)
			.sort()
		const firstLog = logs[0]
		if (!firstLog) return { stepId: "", stepLabel: "" }
		const content = await readFile(join(dir, firstLog), "utf-8")
		return {
			stepId: /^step:\s*(.+)$/m.exec(content)?.[1]?.trim() ?? "",
			stepLabel: /^label:\s*(.+)$/m.exec(content)?.[1]?.trim() ?? "",
		}
	} catch (err) {
		if (!isMissingPathError(err)) throw err
		return { stepId: "", stepLabel: "" }
	}
}

function isMissingPathError(err: unknown): boolean {
	return typeof err === "object" && err !== null && "code" in err && (err as { code?: unknown }).code === "ENOENT"
}
