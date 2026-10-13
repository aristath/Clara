import { error, json, type RequestEvent } from "$lib/server/http-kit"
import {
	createDefaultPlaybookDefinition,
	getPlaybookMarkdown,
	listPlaybookEntries,
	savePlaybook,
	serializePlaybook,
} from "$lib/server/playbooks/definitions"
import { readJsonObjectBody } from "$lib/server/http"

export function GET() {
	return json(listPlaybookEntries().map(serializePlaybook))
}

export async function POST({ request }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	const rawName = typeof body.name === "string" ? body.name.trim() : ""
	const name = rawName || "Untitled playbook"
	try {
		const playbook = createDefaultPlaybookDefinition(
			name,
			listPlaybookEntries().map((item) => item.id),
		)
		const saved = savePlaybook(playbook)
		return json({ ...serializePlaybook(saved), markdown: getPlaybookMarkdown(saved.id) ?? "" }, { status: 201 })
	} catch (err: unknown) {
		error(400, err instanceof Error ? err.message : String(err))
	}
}
