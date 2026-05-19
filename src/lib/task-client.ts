import type { RunMode } from "$lib/run-mode"
import { parseTaskRunStreamLine, type TaskLiveStreamEvent } from "$lib/task-run-view"
import type { TaskDefinitionEntry } from "$lib/types/task"

export type TaskListItem = TaskDefinitionEntry
export type TaskPayload = TaskDefinitionEntry & { markdown: string }

export interface TaskValidationResult {
	ok: boolean
	errors: string[]
	warnings: string[]
}

async function readError(response: Response): Promise<string> {
	try {
		const body = await response.json()
		return typeof body.message === "string" ? body.message : response.statusText
	} catch {
		return response.statusText
	}
}

async function expectOk(response: Response): Promise<Response> {
	if (!response.ok) throw new Error(await readError(response))
	return response
}

export async function listTasks(): Promise<TaskListItem[]> {
	const response = await expectOk(await fetch("/api/tasks"))
	return await response.json()
}

export async function loadTask(id: string, signal?: AbortSignal): Promise<TaskPayload> {
	const response = await expectOk(await fetch(`/api/tasks/${encodeURIComponent(id)}`, { signal }))
	return await response.json()
}

export async function createTask(name: string): Promise<TaskPayload> {
	const response = await expectOk(
		await fetch("/api/tasks", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ name }),
		}),
	)
	return await response.json()
}

export async function saveTaskMarkdown(id: string, markdown: string): Promise<TaskPayload> {
	const response = await expectOk(
		await fetch(`/api/tasks/${encodeURIComponent(id)}`, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ markdown }),
		}),
	)
	return await response.json()
}

export async function deleteTask(id: string): Promise<void> {
	await expectOk(await fetch(`/api/tasks/${encodeURIComponent(id)}`, { method: "DELETE" }))
}

export async function validateTask(id: string): Promise<TaskValidationResult> {
	const response = await expectOk(await fetch(`/api/tasks/${encodeURIComponent(id)}/validate`))
	return await response.json()
}

export async function startTaskRun(id: string, mode: RunMode): Promise<ReadableStream<Uint8Array>> {
	const response = await expectOk(
		await fetch(`/api/tasks/${encodeURIComponent(id)}/run`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ mode }),
		}),
	)
	if (!response.body) throw new Error("Empty response")
	return response.body
}

export async function reconnectTaskRun(
	id: string,
	signal?: AbortSignal,
): Promise<ReadableStream<Uint8Array> | null> {
	const response = await fetch(`/api/tasks/${encodeURIComponent(id)}/run`, { signal })
	if (response.status === 204) return null
	await expectOk(response)
	return response.body
}

export async function stopTaskRun(id: string): Promise<void> {
	await expectOk(await fetch(`/api/tasks/${encodeURIComponent(id)}/run`, { method: "DELETE" }))
}

export async function readTaskRunStream(
	body: ReadableStream<Uint8Array>,
	onEvent: (event: TaskLiveStreamEvent) => void,
): Promise<void> {
	const reader = body.getReader()
	const decoder = new TextDecoder()
	let buffer = ""
	while (true) {
		const { done, value } = await reader.read()
		if (done) break
		buffer += decoder.decode(value, { stream: true })
		const lines = buffer.split("\n")
		buffer = lines.pop() ?? ""
		for (const line of lines) {
			const event = parseTaskRunStreamLine(line)
			if (event) onEvent(event)
		}
	}

	buffer += decoder.decode()
	if (buffer.trim()) {
		const event = parseTaskRunStreamLine(buffer)
		if (event) onEvent(event)
	}
}
