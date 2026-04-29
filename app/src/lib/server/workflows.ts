import { readFile, writeFile, readdir, unlink, mkdir } from "node:fs/promises"
import { join } from "node:path"
import type { Workflow } from "$lib/types/workflow"
import { validateWorkflow } from "./validation"

const DATA_DIR = join(process.cwd(), "data", "workflows")

async function ensureDir() {
	await mkdir(DATA_DIR, { recursive: true })
}

export async function listWorkflows(): Promise<Workflow[]> {
	await ensureDir()
	const files = (await readdir(DATA_DIR)).filter((f) => f.endsWith(".json"))
	const settled = await Promise.allSettled(
		files.map(async (f) => {
			const raw = await readFile(join(DATA_DIR, f), "utf-8")
			return validateWorkflow(JSON.parse(raw))
		})
	)
	const results: Workflow[] = []
	for (const r of settled) {
		if (r.status === "fulfilled") results.push(r.value)
		else console.error("Failed to load workflow file:", r.reason)
	}
	return results.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

export async function getWorkflow(id: string): Promise<Workflow | null> {
	try {
		const raw = await readFile(join(DATA_DIR, `${id}.json`), "utf-8")
		return validateWorkflow(JSON.parse(raw))
	} catch {
		return null
	}
}

export async function saveWorkflow(workflow: Workflow): Promise<void> {
	await ensureDir()
	const normalized = validateWorkflow(workflow)
	await writeFile(join(DATA_DIR, `${normalized.id}.json`), JSON.stringify(normalized, null, 2))
}

export async function deleteWorkflow(id: string): Promise<void> {
	await unlink(join(DATA_DIR, `${id}.json`))
}
