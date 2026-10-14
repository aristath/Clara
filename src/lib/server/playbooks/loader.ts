import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type { PlaybookDefinition, PlaybookSchedulePolicy, PlaybookStep } from "$lib/types/playbook"
import { validatePlaybookRunAs } from "./validation"

interface PlaybookJsonMeta {
	name?: string
	description?: string
	tags?: string[]
	runAs?: PlaybookDefinition["runAs"]
	verbatimInputs?: string[]
	enabled?: boolean
	schedule?: string | null
	cwd?: string
	statePath?: string
	/** Wall-clock budget (seconds) for the orchestrator step; 0/undefined = unbounded. */
	timeout?: number
	/** Idle/stale-based scheduling, mirroring markdown frontmatter staleAfterSeconds/runWhen/priority. */
	schedulePolicy?: PlaybookSchedulePolicy
}

/** Coerce a playbook.json schedulePolicy into a clean PlaybookSchedulePolicy (drops unknown/invalid fields). */
function normalizeSchedulePolicy(value: PlaybookSchedulePolicy | undefined): PlaybookSchedulePolicy | undefined {
	if (!value || typeof value !== "object") return undefined
	const policy: PlaybookSchedulePolicy = {}
	if (typeof value.staleAfterSeconds === "number" && Number.isFinite(value.staleAfterSeconds)) {
		policy.staleAfterSeconds = Math.max(0, Math.floor(value.staleAfterSeconds))
	}
	if (value.runWhen === "idle" || value.runWhen === "immediate") policy.runWhen = value.runWhen
	if (typeof value.priority === "number" && Number.isFinite(value.priority))
		policy.priority = Math.trunc(value.priority)
	return Object.keys(policy).length > 0 ? policy : undefined
}

/** Check if a directory contains a playbook.js orchestrator file. */
export function playbookDirHasOrchestrator(dir: string): boolean {
	if (!existsSync(dir)) return false
	const entries = readdirSync(dir, { withFileTypes: true })
	return entries.some((e) => e.isFile() && e.name === "playbook.js")
}

/** Get the path to playbook.js in a directory, or null. */
function getOrchestratorPath(dir: string): string | null {
	if (!existsSync(dir)) return null
	const playbookJs = join(dir, "playbook.js")
	return existsSync(playbookJs) ? playbookJs : null
}

/** Read the orchestrator source code. */
export function readOrchestratorSource(dir: string): string | null {
	const path = getOrchestratorPath(dir)
	if (!path) return null
	return readFileSync(path, "utf8")
}

/** Read optional playbook.json metadata from a playbook directory. */
function readPlaybookJson(dir: string): PlaybookJsonMeta | null {
	const jsonPath = join(dir, "playbook.json")
	if (!existsSync(jsonPath)) return null
	try {
		const content = readFileSync(jsonPath, "utf8")
		return JSON.parse(content) as PlaybookJsonMeta
	} catch {
		return null
	}
}

/**
 * Convert a folder-based playbook into a PlaybookDefinition.
 * The folder contains playbook.js (the orchestrator), optionally playbook.json (metadata),
 * and step files (.md, .py, .sh, etc.).
 */
export function folderToPlaybookDefinition(playbookDir: string, playbookId: string): PlaybookDefinition {
	const meta = readPlaybookJson(playbookDir) ?? {}
	const enabled = meta.enabled ?? false
	const schedule = meta.schedule ?? null
	const schedulePolicy = normalizeSchedulePolicy(meta.schedulePolicy)
	if (
		meta.verbatimInputs !== undefined &&
		(!Array.isArray(meta.verbatimInputs) ||
			!meta.verbatimInputs.every((name) => typeof name === "string" && /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)))
	)
		throw new Error("verbatimInputs must be an array of input names")

	return {
		id: playbookId,
		name: meta.name ?? playbookId,
		description: meta.description ?? undefined,
		tags: meta.tags ?? undefined,
		runAs: validatePlaybookRunAs(meta.runAs),
		...(meta.verbatimInputs ? { verbatimInputs: meta.verbatimInputs } : {}),
		enabled,
		schedule,
		cwd: meta.cwd ?? playbookDir,
		statePath: meta.statePath ?? undefined,
		...(schedulePolicy ? { schedulePolicy } : {}),
		playbookDir,
		steps: [
			{
				id: "orchestrator",
				type: "orchestrator",
				file: "playbook.js",
				...(typeof meta.timeout === "number" && meta.timeout > 0 ? { timeout: meta.timeout } : {}),
			},
		] as PlaybookStep[],
	}
}
