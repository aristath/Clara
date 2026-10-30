import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { createPlaybook, listPlaybookEntries, serializePlaybook } from "$lib/server/playbooks/definitions"
import { readJsonObjectBody } from "$lib/server/http"
export function GET() {
	return json(listPlaybookEntries().map(serializePlaybook))
}
export async function POST({ request }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	const name = (typeof body.name === "string" ? body.name.trim() : "") || "Untitled playbook"
	try {
		return json(serializePlaybook(createPlaybook(name)), { status: 201 })
	} catch (err) {
		error(400, err instanceof Error ? err.message : String(err))
	}
}
