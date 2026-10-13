import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { lintPlaybook } from "$lib/server/playbooks/definitions"

export function GET({ params }: RequestEvent) {
	const id = params.id
	if (!id) error(400, "Playbook id is required")
	const result = lintPlaybook(id)
	if (!result) error(404, "Playbook not found")
	return json(result)
}
