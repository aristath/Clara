import { json, error } from "@sveltejs/kit"
import { getWorkflow, saveWorkflow, deleteWorkflow } from "$lib/server/workflows"
import { validateWorkflow } from "$lib/server/validation"
import { ensureWorkflowSchedulerStarted, syncWorkflowScheduler } from "$lib/server/scheduler"

export async function GET({ params }) {
	await ensureWorkflowSchedulerStarted()
	const workflow = await getWorkflow(params.id)
	if (!workflow) error(404, "Not found")
	return json(workflow)
}

export async function PUT({ params, request }) {
	await ensureWorkflowSchedulerStarted()
	const existing = await getWorkflow(params.id)
	if (!existing) error(404, "Not found")
	const body = await request.json()
	const updated = validateWorkflow({
		...existing,
		...body,
		id: params.id,
		createdAt: existing.createdAt,
		updatedAt: new Date().toISOString(),
	})
	await saveWorkflow(updated)
	await syncWorkflowScheduler()
	return json(updated)
}

export async function DELETE({ params }) {
	await ensureWorkflowSchedulerStarted()
	const existing = await getWorkflow(params.id)
	if (!existing) error(404, "Not found")
	await deleteWorkflow(params.id)
	await syncWorkflowScheduler()
	return json({ ok: true })
}
