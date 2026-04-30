import { readFile, writeFile, unlink } from "node:fs/promises"
import { mkdirSync } from "node:fs"
import { join } from "node:path"
import type { Workflow } from "$lib/types/workflow"
import { validateWorkflow } from "./validation"
import { OVERLAY_DIR, getCachedMergeFileLists, invalidateFileCache } from "./overlay"

export function toSlug(name: string): string {
	return (
		name
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "") || "workflow"
	)
}

export function uniqueSlug(name: string, existingIds: Iterable<string>): string {
	const taken = new Set(existingIds)
	const base = toSlug(name)
	if (!taken.has(base)) return base
	for (let i = 2; ; i++) {
		const candidate = `${base}-${i}`
		if (!taken.has(candidate)) return candidate
	}
}

const CORE_DATA_DIR = join(process.cwd(), "data", "workflows")
const OVERLAY_DATA_DIR = join(OVERLAY_DIR, "workflows")

async function ensureOverlayDir() {
	mkdirSync(OVERLAY_DIR, { recursive: true })
	mkdirSync(OVERLAY_DATA_DIR, { recursive: true })
}

export async function listWorkflows(): Promise<Workflow[]> {
	const files = await getCachedMergeFileLists(CORE_DATA_DIR, OVERLAY_DATA_DIR, ".json")
	const settled = await Promise.allSettled(
		files.map(async (f) => {
			const raw = await readFile(f.fullPath, "utf-8")
			return validateWorkflow(JSON.parse(raw))
		})
	)
	const results: Workflow[] = []
	for (const r of settled) {
		if (r.status === "fulfilled") results.push(r.value)
		else console.error("Failed to load workflow file:", r.reason)
	}
	return results.sort((a, b) => a.name.localeCompare(b.name))
}

export async function getWorkflow(id: string): Promise<Workflow | null> {
	// Try overlay first (override wins)
	const overlayPath = join(OVERLAY_DATA_DIR, `${id}.json`)
	try {
		const raw = await readFile(overlayPath, "utf-8")
		return validateWorkflow(JSON.parse(raw))
	} catch { /* not in overlay */ }

	// Fall back to core
	const corePath = join(CORE_DATA_DIR, `${id}.json`)
	try {
		const raw = await readFile(corePath, "utf-8")
		return validateWorkflow(JSON.parse(raw))
	} catch {
		return null
	}
}

export async function saveWorkflow(workflow: Workflow): Promise<void> {
	await ensureOverlayDir()
	const normalized = validateWorkflow(workflow)
	await writeFile(join(OVERLAY_DATA_DIR, `${normalized.id}.json`), JSON.stringify(normalized, null, 2))
	invalidateFileCache()
}

export async function getWorkflowByName(nameOrSlug: string): Promise<Workflow | null> {
	const byId = await getWorkflow(nameOrSlug)
	if (byId) return byId
	const all = await listWorkflows()
	return all.find(w => w.name.toLowerCase() === nameOrSlug.toLowerCase()) ?? null
}

export async function deleteWorkflow(id: string): Promise<void> {
	const overlayPath = join(OVERLAY_DATA_DIR, `${id}.json`)
	try {
		await unlink(overlayPath)
	} catch (err: any) {
		if (err.code !== "ENOENT") throw err
	}
	invalidateFileCache()
}
