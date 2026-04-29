import { json, error } from "@sveltejs/kit"
import { getWorkflow, saveWorkflow, deleteWorkflow } from "$lib/server/workflows"

export async function GET({ params }) {
	const workflow = await getWorkflow(params.id)
	if (!workflow) error(404, "Not found")
	return json(workflow)
}

export async function PUT({ params, request }) {
	const existing = await getWorkflow(params.id)
	if (!existing) error(404, "Not found")
	const body = await request.json()
	const updated = { ...existing, ...body, id: params.id, updatedAt: new Date().toISOString() }
	await saveWorkflow(updated)
	return json(updated)
}

export async function DELETE({ params }) {
	const existing = await getWorkflow(params.id)
	if (!existing) error(404, "Not found")
	await deleteWorkflow(params.id)
	return json({ ok: true })
}
