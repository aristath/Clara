import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { getPlaybookMarkdown, serializePlaybook } from "$lib/server/playbooks/definitions"
import { isFolderPlaybook, updateFolderPlaybookMeta } from "$lib/server/playbooks/folder-files"
import { readJsonObjectBody } from "$lib/server/http"
import type { PlaybookMetaPatch } from "$lib/types/playbook"

export async function PUT({ params, request }: RequestEvent) {
	const id = params.id
	if (!isFolderPlaybook(id)) error(404, "Playbook is not a folder-based playbook")
	const patch = (await readJsonObjectBody(request)) as PlaybookMetaPatch
	try {
		const saved = updateFolderPlaybookMeta(id, patch)
		return json({ ...serializePlaybook(saved), markdown: getPlaybookMarkdown(id) ?? "" })
	} catch (err: unknown) {
		error(400, err instanceof Error ? err.message : String(err))
	}
}
