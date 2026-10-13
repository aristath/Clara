import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { getChatRunRecord, listChatRunEvents } from "$lib/server/observability/chat-run-history"
import { getAppHandle } from "$lib/server/core/app-db"
import { taskRunEventToRunEvent, taskRunToRunRecord } from "$lib/server/observability/runs-view"
import { boundedQueryInteger } from "$lib/server/http"

export function GET({ params, url }: RequestEvent) {
	const id = params.id
	if (!id) error(400, "Run id is required")
	const limit = boundedQueryInteger(url.searchParams.get("limit"), "limit", 500, 1, 1000)
	const app = getAppHandle()
	const taskRun = app.getTaskRun(id)
	if (taskRun) {
		return json({
			run: taskRunToRunRecord(taskRun),
			inputs: taskRun.inputs,
			taskHash: taskRun.taskHash,
			steps: app.listTaskRunSteps(id),
			events: app.listTaskRunEvents(id, limit).map(taskRunEventToRunEvent),
		})
	}
	const run = getChatRunRecord(id)
	if (!run) error(404, "Run not found")
	return json({ run, events: listChatRunEvents(id, limit) })
}
