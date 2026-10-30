import { error, json, type RequestEvent } from "$lib/server/http-kit"
import {
	deletePlaybook,
	getPlaybookEntry,
	serializePlaybook,
	playbookDefinitionExists,
} from "$lib/server/playbooks/definitions"

export function GET({ params }: RequestEvent) {
	const id = params.id
	const playbook = getPlaybookEntry(id)
	if (!playbook) error(404, "Playbook not found")
	return json(serializePlaybook(playbook))
}

export function DELETE({ params }: RequestEvent) {
	const id = params.id
	if (!playbookDefinitionExists(id)) error(404, "Playbook not found")
	try {
		deletePlaybook(id)
	} catch (err: unknown) {
		error(409, err instanceof Error ? err.message : String(err))
	}
	return json({ ok: true })
}
