import { error, json, type RequestEvent } from "@sveltejs/kit"
import { getWorkflow } from "$lib/server/workflows"
import { loadSettings } from "$lib/server/settings"
import { lintWorkflow } from "$lib/server/workflow-lint"

export async function GET({ params }: RequestEvent) {
	const id = params.id
	if (!id) error(400, "Workflow id is required")
	const [workflow, settings] = await Promise.all([getWorkflow(id), loadSettings()])
	if (!workflow) error(404, "Workflow not found")
	return json(lintWorkflow(workflow, settings))
}
