import { json, error, type RequestEvent } from "@sveltejs/kit"
import { getWorkflow, saveWorkflow, deleteWorkflow } from "$lib/server/workflows"
import { validateWorkflow } from "$lib/server/validation"
import { ensureWorkflowSchedulerStarted, syncWorkflowScheduler } from "$lib/server/scheduler"

export async function GET({ params }: RequestEvent) {
	await ensureWorkflowSchedulerStarted()
	const id = params.id!
	const workflow = await getWorkflow(id)
	if (!workflow) error(404, "Not found")
	return json(workflow)
}

export async function PUT({ params, request }: RequestEvent) {
	await ensureWorkflowSchedulerStarted()
	const id = params.id!
	const existing = await getWorkflow(id)
	if (!existing) error(404, "Not found")
	const body = await request.json()
	const updated = validateWorkflow({
		...existing,
		...body,
		id,
		createdAt: existing!.createdAt,
		updatedAt: new Date().toISOString(),
	})
	await saveWorkflow(updated)
	await syncWorkflowScheduler()
	return json(updated)
}

export async function DELETE({ params }: RequestEvent) {
	await ensureWorkflowSchedulerStarted()
	const id = params.id!
	const existing = await getWorkflow(id)
	if (!existing) error(404, "Not found")
	await deleteWorkflow(id)
	await syncWorkflowScheduler()
	return json({ ok: true })
}
