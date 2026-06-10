import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { createFolderTaskFile, isFolderTask, listFolderTaskFiles } from "$lib/server/tasks/folder-files"
import { readJsonObjectBody } from "$lib/server/http"

export function GET({ params }: RequestEvent) {
	const id = params.id!
	if (!isFolderTask(id)) error(404, "Task is not a folder-based task")
	return json(listFolderTaskFiles(id))
}

export async function POST({ params, request }: RequestEvent) {
	const id = params.id!
	if (!isFolderTask(id)) error(404, "Task is not a folder-based task")
	const body = await readJsonObjectBody(request)
	const name = typeof body.name === "string" ? body.name.trim() : ""
	if (!name) error(400, "name must be a non-empty string")
	const content = typeof body.content === "string" ? body.content : ""
	try {
		return json(createFolderTaskFile(id, name, content), { status: 201 })
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : String(err)
		error(message.includes("already exists") ? 409 : 400, message)
	}
}
