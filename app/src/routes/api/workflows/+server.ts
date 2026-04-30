import { json, type RequestEvent } from "@sveltejs/kit"
import { listWorkflows, saveWorkflow, uniqueSlug } from "$lib/server/workflows"
import type { Workflow } from "$lib/types/workflow"
import { validateWorkflow } from "$lib/server/validation"
import { ensureWorkflowSchedulerStarted, syncWorkflowScheduler } from "$lib/server/scheduler"

export async function GET() {
	await ensureWorkflowSchedulerStarted()
	const workflows = await listWorkflows()
	return json(workflows)
}

export async function POST({ request }: RequestEvent) {
	await ensureWorkflowSchedulerStarted()
	const body = await request.json()
	const name: string = body.name ?? "Untitled workflow"
	const existing = await listWorkflows()
	const workflow: Workflow = validateWorkflow({
		id: uniqueSlug(name, existing.map((w) => w.id)),
		name,
		schedule: null,
		enabled: false,
		steps: [],
	})
	await saveWorkflow(workflow)
	await syncWorkflowScheduler()
	return json(workflow, { status: 201 })
}
