import { json } from "@sveltejs/kit"
import { listWorkflows, saveWorkflow } from "$lib/server/workflows"
import type { Workflow } from "$lib/types/workflow"

export async function GET() {
	const workflows = await listWorkflows()
	return json(workflows)
}

export async function POST({ request }) {
	const body = await request.json()
	const now = new Date().toISOString()
	const workflow: Workflow = {
		id: crypto.randomUUID(),
		name: body.name ?? "Untitled workflow",
		schedule: null,
		enabled: false,
		nodes: [],
		edges: [],
		createdAt: now,
		updatedAt: now,
	}
	await saveWorkflow(workflow)
	return json(workflow, { status: 201 })
}
