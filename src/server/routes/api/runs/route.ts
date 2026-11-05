import { playbookRunVisibleToUser } from "$lib/server/playbooks/access"
import { currentUserId } from "$lib/server/core/users"
import { json, type RequestEvent } from "$lib/server/http-kit"
import { listChatRunRecords } from "$lib/server/observability/chat-run-history"
import { getAppHandle } from "$lib/server/core/app-store"
import { playbookRunToRunRecord } from "$lib/server/observability/runs-view"
import { boundedQueryInteger } from "$lib/server/http"

export function GET({ url }: RequestEvent) {
	const limit = boundedQueryInteger(url.searchParams.get("limit"), "limit", 50, 1, 200)
	const taskRuns = getAppHandle()
		.listPlaybookRuns(limit)
		.filter((run) => playbookRunVisibleToUser(run, currentUserId()))
		.map(playbookRunToRunRecord)
	const chatRuns = listChatRunRecords(limit)
	const runs = [...taskRuns, ...chatRuns].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit)
	return json(runs)
}
