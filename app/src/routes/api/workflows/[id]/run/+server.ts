import { error } from "@sveltejs/kit"
import { getWorkflow } from "$lib/server/workflows"
import { loadSettings } from "$lib/server/settings"
import { executeWorkflow } from "$lib/server/executor"
import { ensureWorkflowSchedulerStarted } from "$lib/server/scheduler"

export async function POST({ params }) {
	await ensureWorkflowSchedulerStarted()
	const [workflow, settings] = await Promise.all([getWorkflow(params.id), loadSettings()])
	if (!workflow) error(404, "Not found")
	if (!settings.defaultModel) error(400, "No model selected — configure one in settings")

	const encoder = new TextEncoder()
	const stream = new ReadableStream({
		async start(controller) {
			try {
				for await (const event of executeWorkflow(workflow, settings)) {
					controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`))
				}
			} catch (err: any) {
				controller.enqueue(
					encoder.encode(`data: ${JSON.stringify({ type: "error", error: err.message })}\n\n`)
				)
			} finally {
				controller.close()
			}
		},
	})

	return new Response(stream, {
		headers: {
			"Content-Type": "text/event-stream",
			"Cache-Control": "no-cache",
			"X-Accel-Buffering": "no",
		},
	})
}
