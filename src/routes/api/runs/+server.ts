import { json, type RequestEvent } from "@sveltejs/kit"
import { listRunRecords } from "$lib/server/observability/run-history"
import { getAppHandle } from "$lib/server/core/app-db"
import { taskRunToRunRecord } from "$lib/server/observability/runs-view"

export function GET({ url }: RequestEvent) {
	const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit") ?? 50) || 50))
	const taskRuns = getAppHandle().listTaskRuns(limit).map(taskRunToRunRecord)
	const chatRuns = listRunRecords(limit).filter((run) => run.kind === "chat")
	const runs = [...taskRuns, ...chatRuns]
		.sort((a, b) => b.updatedAt - a.updatedAt)
		.slice(0, limit)
	return json(runs)
}
