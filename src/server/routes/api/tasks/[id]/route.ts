import { error, json, type RequestEvent } from "$lib/server/http-kit"
import type { TaskDefinition } from "$lib/types/task"
import {
	deleteTask,
	getTaskEntry,
	getTaskMarkdown,
	saveOrchestrator,
	saveTaskMarkdown,
	serializeTask,
	taskDefinitionExists,
} from "$lib/server/tasks/definitions"
import { ensureSchedulerStarted, syncScheduler } from "$lib/server/scheduling/scheduler"
import { readJsonObjectBody } from "$lib/server/http"

export function GET({ params }: RequestEvent) {
	const id = params.id!
	const task = getTaskEntry(id)
	if (!task) error(404, "Task not found")
	return json({ ...serializeTask(task), markdown: getTaskMarkdown(id) ?? "" })
}

export async function PUT({ params, request }: RequestEvent) {
	await ensureSchedulerStarted()
	const id = params.id!
	const existing = getTaskEntry(id)
	if (!existing) error(404, "Task not found")
	const body = await readJsonObjectBody(request)
	const markdown = typeof body.markdown === "string" ? body.markdown : ""
	if (!markdown.trim()) error(400, "markdown must be a non-empty string")
	try {
		// Folder-based (orchestrator) tasks expose their task.js as "markdown"; save it back
		// as the orchestrator script. Plain markdown tasks save as a markdown override.
		const isOrchestrator = Boolean(existing.taskDir)
		const saved: TaskDefinition = isOrchestrator
			? saveOrchestrator(id, markdown)
			: saveTaskMarkdown(id, markdown)
		await syncScheduler()
		return json({ ...serializeTask(saved), markdown: getTaskMarkdown(id) ?? "" })
	} catch (err: unknown) {
		error(400, err instanceof Error ? err.message : String(err))
	}
}

export async function DELETE({ params }: RequestEvent) {
	await ensureSchedulerStarted()
	const id = params.id!
	if (!taskDefinitionExists(id)) error(404, "Task not found")
	try {
		deleteTask(id)
		await syncScheduler()
	} catch (err: unknown) {
		error(409, err instanceof Error ? err.message : String(err))
	}
	return json({ ok: true })
}
