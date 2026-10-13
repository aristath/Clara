import { error, json, type RequestEvent } from "$lib/server/http-kit"
import {
	deleteFolderPlaybookFile,
	isFolderPlaybook,
	readFolderPlaybookFile,
	writeFolderPlaybookFile,
} from "$lib/server/playbooks/folder-files"
import { readJsonObjectBody } from "$lib/server/http"

export function GET({ params }: RequestEvent) {
	const id = params.id
	const file = params.file
	if (!isFolderPlaybook(id)) error(404, "Playbook is not a folder-based playbook")
	try {
		return json(readFolderPlaybookFile(id, file))
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : String(err)
		error(message.includes("not found") ? 404 : 400, message)
	}
}

export async function PUT({ params, request }: RequestEvent) {
	const id = params.id
	const file = params.file
	if (!isFolderPlaybook(id)) error(404, "Playbook is not a folder-based playbook")
	const body = await readJsonObjectBody(request)
	const content = typeof body.content === "string" ? body.content : null
	if (content === null) error(400, "content must be a string")
	try {
		const info = writeFolderPlaybookFile(id, file, content)

		return json(info)
	} catch (err: unknown) {
		error(400, err instanceof Error ? err.message : String(err))
	}
}

export function DELETE({ params }: RequestEvent) {
	const id = params.id
	const file = params.file
	if (!isFolderPlaybook(id)) error(404, "Playbook is not a folder-based playbook")
	try {
		deleteFolderPlaybookFile(id, file)
		return json({ ok: true })
	} catch (err: unknown) {
		const message = err instanceof Error ? err.message : String(err)
		if (message.includes("not found")) error(404, message)
		if (message.includes("cannot be deleted")) error(409, message)
		error(400, message)
	}
}
