import { error, json, type RequestEvent } from "@sveltejs/kit"
import { getRunRecord, listRunEvents } from "$lib/server/observability/run-history"
import { getAppHandle } from "$lib/server/core/app-db"
import { taskRunEventToRunEvent, taskRunToRunRecord } from "$lib/server/observability/runs-view"

export function GET({ params, url }: RequestEvent) {
	const id = params.id
	if (!id) error(400, "Run id is required")
	const limit = Math.max(1, Math.min(1000, Number(url.searchParams.get("limit") ?? 500) || 500))
	const app = getAppHandle()
	const taskRun = app.getTaskRun(id)
	if (taskRun) {
		return json({
			run: taskRunToRunRecord(taskRun),
			steps: app.listTaskRunSteps(id),
			events: app.listTaskRunEvents(id, limit).map(taskRunEventToRunEvent),
		})
	}
	const run = getRunRecord(id)
	if (!run) error(404, "Run not found")
	return json({ run, events: listRunEvents(id, limit) })
}
