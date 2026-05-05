import { error, json, type RequestEvent } from "@sveltejs/kit"
import { lintPipeline } from "$lib/server/task-pipelines"

export function GET({ params }: RequestEvent) {
	const id = params.id
	if (!id) error(400, "Pipeline id is required")
	const result = lintPipeline(id)
	if (!result) error(404, "Pipeline not found")
	return json(result)
}
