import { json } from "@sveltejs/kit"
import { listWorkflows, saveWorkflow } from "$lib/server/workflows"
import type { Workflow } from "$lib/types/workflow"
import { validateWorkflow } from "$lib/server/validation"
import { ensureWorkflowSchedulerStarted, syncWorkflowScheduler } from "$lib/server/scheduler"

export async function GET() {
	await ensureWorkflowSchedulerStarted()
	const workflows = await listWorkflows()
	return json(workflows)
}

export async function POST({ request }) {
	await ensureWorkflowSchedulerStarted()
	const body = await request.json()
	const now = new Date().toISOString()
	const workflow: Workflow = validateWorkflow({
		id: crypto.randomUUID(),
		name: body.name ?? "Untitled workflow",
		schedule: null,
		enabled: false,
		nodes: [],
		edges: [],
		createdAt: now,
		updatedAt: now,
	})
	await saveWorkflow(workflow)
	await syncWorkflowScheduler()
	return json(workflow, { status: 201 })
}
