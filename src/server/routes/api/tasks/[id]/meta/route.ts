import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { getTaskMarkdown, serializeTask } from "$lib/server/tasks/definitions"
import { isFolderTask, updateFolderTaskMeta } from "$lib/server/tasks/folder-files"
import { ensureSchedulerStarted, syncScheduler } from "$lib/server/scheduling/scheduler"
import { readJsonObjectBody } from "$lib/server/http"
import type { TaskMetaPatch } from "$lib/types/task"

export async function PUT({ params, request }: RequestEvent) {
	const id = params.id!
	if (!isFolderTask(id)) error(404, "Task is not a folder-based task")
	await ensureSchedulerStarted()
	const patch = (await readJsonObjectBody(request)) as TaskMetaPatch
	try {
		const saved = updateFolderTaskMeta(id, patch)
		await syncScheduler()
		return json({ ...serializeTask(saved), markdown: getTaskMarkdown(id) ?? "" })
	} catch (err: unknown) {
		error(400, err instanceof Error ? err.message : String(err))
	}
}
