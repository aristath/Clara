import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { createFolderPlaybookFile, isFolderPlaybook, listFolderPlaybookFiles } from "$lib/server/playbooks/folder-files"
import { readJsonObjectBody } from "$lib/server/http"

export function GET({ params }: RequestEvent) {
	const id = params.id
	if (!isFolderPlaybook(id)) error(404, "Playbook is not a folder-based playbook")
	return json(listFolderPlaybookFiles(id))
}

export async function POST({ params, request }: RequestEvent) {
	const id = params.id
	if (!isFolderPlaybook(id)) error(404, "Playbook is not a folder-based playbook")
	const body = await readJsonObjectBody(request)
	const name = typeof body.name === "string" ? body.name.trim() : ""
	if (!name) error(400, "name must be a non-empty string")
	const content = typeof body.content === "string" ? body.content : ""
	try {
		return json(createFolderPlaybookFile(id, name, content), { status: 201 })
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : String(err)
		error(message.includes("already exists") ? 409 : 400, message)
	}
}
