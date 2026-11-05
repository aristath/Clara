import { playbookRunVisibleToUser } from "$lib/server/playbooks/access"
import { currentUserId } from "$lib/server/core/users"
import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { getChatRunRecord, listChatRunEvents } from "$lib/server/observability/chat-run-history"
import { getAppHandle } from "$lib/server/core/app-store"
import { playbookRunEventToRunEvent, playbookRunToRunRecord } from "$lib/server/observability/runs-view"
import { boundedQueryInteger } from "$lib/server/http"

export function GET({ params, url }: RequestEvent) {
	const id = params.id
	if (!id) error(400, "Run id is required")
	const limit = boundedQueryInteger(url.searchParams.get("limit"), "limit", 500, 1, 1000)
	const app = getAppHandle()
	const playbookRun = app.getPlaybookRun(id)
	if (playbookRun) {
		if (!playbookRunVisibleToUser(playbookRun, currentUserId())) error(404, "Run not found")
		return json({
			run: playbookRunToRunRecord(playbookRun),
			inputs: playbookRun.inputs,
			playbookHash: playbookRun.playbookHash,
			reasoningEffort: playbookRun.reasoningEffort,
			steps: app.listPlaybookRunSteps(id),
			events: app.listPlaybookRunEvents(id, limit).map(playbookRunEventToRunEvent),
		})
	}
	const run = getChatRunRecord(id)
	if (!run) error(404, "Run not found")
	return json({ run, events: listChatRunEvents(id, limit) })
}
