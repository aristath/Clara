import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import type { TaskDefinition, TaskSchedulePolicy, TaskStep } from "$lib/types/task"

interface TaskJsonMeta {
	name?: string
	description?: string
	tags?: string[]
	enabled?: boolean
	schedule?: string | null
	cwd?: string
	statePath?: string
	/** Wall-clock budget (seconds) for the orchestrator step; 0/undefined = unbounded. */
	timeout?: number
	/** Idle/stale-based scheduling, mirroring markdown frontmatter staleAfterSeconds/runWhen/priority. */
	schedulePolicy?: TaskSchedulePolicy
}

/** Coerce a task.json schedulePolicy into a clean TaskSchedulePolicy (drops unknown/invalid fields). */
function normalizeSchedulePolicy(value: TaskSchedulePolicy | undefined): TaskSchedulePolicy | undefined {
	if (!value || typeof value !== "object") return undefined
	const policy: TaskSchedulePolicy = {}
	if (typeof value.staleAfterSeconds === "number" && Number.isFinite(value.staleAfterSeconds)) {
		policy.staleAfterSeconds = Math.max(0, Math.floor(value.staleAfterSeconds))
	}
	if (value.runWhen === "idle" || value.runWhen === "immediate") policy.runWhen = value.runWhen
	if (typeof value.priority === "number" && Number.isFinite(value.priority)) policy.priority = Math.trunc(value.priority)
	return Object.keys(policy).length > 0 ? policy : undefined
}

/** Check if a directory contains a task.js orchestrator file. */
export function taskDirHasOrchestrator(dir: string): boolean {
	if (!existsSync(dir)) return false
	const entries = readdirSync(dir, { withFileTypes: true })
	return entries.some((e) => e.isFile() && e.name === "task.js")
}

/** Get the path to task.js in a directory, or null. */
export function getOrchestratorPath(dir: string): string | null {
	if (!existsSync(dir)) return null
	const taskJs = join(dir, "task.js")
	return existsSync(taskJs) ? taskJs : null
}

/** Read the orchestrator source code. */
export function readOrchestratorSource(dir: string): string | null {
	const path = getOrchestratorPath(dir)
	if (!path) return null
	return readFileSync(path, "utf8")
}

/** Read optional task.json metadata from a task directory. */
export function readTaskJson(dir: string): TaskJsonMeta | null {
	const jsonPath = join(dir, "task.json")
	if (!existsSync(jsonPath)) return null
	try {
		const content = readFileSync(jsonPath, "utf8")
		return JSON.parse(content) as TaskJsonMeta
	} catch {
		return null
	}
}

/**
 * Convert a folder-based task into a TaskDefinition.
 * The folder contains task.js (the orchestrator), optionally task.json (metadata),
 * and step files (.md, .py, .sh, etc.).
 */
export function folderToTaskDefinition(taskDir: string, taskId: string): TaskDefinition {
	const meta = readTaskJson(taskDir) ?? {}
	const enabled = meta.enabled ?? false
	const schedule = meta.schedule ?? null
	const schedulePolicy = normalizeSchedulePolicy(meta.schedulePolicy)

	return {
		id: taskId,
		name: meta.name ?? taskId,
		description: meta.description ?? undefined,
		tags: meta.tags ?? undefined,
		enabled,
		schedule,
		cwd: meta.cwd ?? taskDir,
		statePath: meta.statePath ?? undefined,
		...(schedulePolicy ? { schedulePolicy } : {}),
		taskDir,
		steps: [
			{
				id: "orchestrator",
				type: "orchestrator",
				file: "task.js",
				...(typeof meta.timeout === "number" && meta.timeout > 0 ? { timeout: meta.timeout } : {}),
			},
		] as TaskStep[],
	}
}
