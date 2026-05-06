import { error, json, type RequestEvent } from "@sveltejs/kit"
import { deletePipeline, getPipeline, getPipelineMarkdown, savePipelineMarkdown } from "$lib/server/task-pipelines"
import { ensureSchedulerStarted, syncScheduler } from "$lib/server/scheduler"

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
	return json({ ...pipeline, markdown: getPipelineMarkdown(id) ?? "" })
}

export async function PUT({ params, request }: RequestEvent) {
	await ensureSchedulerStarted()
	const id = params.id!
	const existing = getPipeline(id)
	if (!existing) error(404, "Pipeline not found")
	const body = await readBody(request)
	const markdown = typeof body.markdown === "string" ? body.markdown : ""
	if (!markdown.trim()) error(400, "markdown must be a non-empty string")
	try {
		const saved = savePipelineMarkdown(id, markdown)
		await syncScheduler()
		return json({ ...saved, markdown: getPipelineMarkdown(id) ?? "" })
	} catch (err: unknown) {
		error(400, err instanceof Error ? err.message : String(err))
	}
}

export async function DELETE({ params }: RequestEvent) {
	await ensureSchedulerStarted()
	const id = params.id!
	if (!getPipeline(id)) error(404, "Pipeline not found")
	try {
		deletePipeline(id)
		await syncScheduler()
	} catch (err: unknown) {
		error(409, err instanceof Error ? err.message : String(err))
	}
	return json({ ok: true })
}
