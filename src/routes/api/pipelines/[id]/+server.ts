import { error, json, type RequestEvent } from "@sveltejs/kit"
import { deletePipeline, getPipeline, savePipeline } from "$lib/server/task-pipelines"
import { validatePipelineDefinition } from "$lib/server/task-pipeline-validation"
import { ensureWorkflowSchedulerStarted, syncWorkflowScheduler } from "$lib/server/scheduler"

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
	let body: unknown
	try {
		body = await request.json()
	} catch {
		error(400, "Invalid JSON")
	}
	if (!isRecord(body)) error(400, "JSON body must be an object")
	return body
}

export function GET({ params }: RequestEvent) {
	const id = params.id!
	const pipeline = getPipeline(id)
	if (!pipeline) error(404, "Pipeline not found")
	return json(pipeline)
}

export async function PUT({ params, request }: RequestEvent) {
	await ensureWorkflowSchedulerStarted()
	const id = params.id!
	const existing = getPipeline(id)
	if (!existing) error(404, "Pipeline not found")
	const body = await readBody(request)
	try {
		const updated = validatePipelineDefinition({ ...existing, ...body, id })
		const saved = savePipeline(updated)
		await syncWorkflowScheduler()
		return json(saved)
	} catch (err: unknown) {
		error(400, err instanceof Error ? err.message : String(err))
	}
}

export async function DELETE({ params }: RequestEvent) {
	await ensureWorkflowSchedulerStarted()
	const id = params.id!
	if (!getPipeline(id)) error(404, "Pipeline not found")
	try {
		deletePipeline(id)
		await syncWorkflowScheduler()
	} catch (err: unknown) {
		error(409, err instanceof Error ? err.message : String(err))
	}
	return json({ ok: true })
}
