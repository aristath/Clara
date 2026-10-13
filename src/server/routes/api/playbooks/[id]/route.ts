import { error, json, type RequestEvent } from "$lib/server/http-kit"
import type { PlaybookDefinition } from "$lib/types/playbook"
import {
	deletePlaybook,
	getPlaybookEntry,
	getPlaybookMarkdown,
	saveOrchestrator,
	savePlaybookMarkdown,
	serializePlaybook,
	playbookDefinitionExists,
} from "$lib/server/playbooks/definitions"
import { readJsonObjectBody } from "$lib/server/http"

export function GET({ params }: RequestEvent) {
	const id = params.id
	const playbook = getPlaybookEntry(id)
	if (!playbook) error(404, "Playbook not found")
	return json({ ...serializePlaybook(playbook), markdown: getPlaybookMarkdown(id) ?? "" })
}

export async function PUT({ params, request }: RequestEvent) {
	const id = params.id
	const existing = getPlaybookEntry(id)
	if (!existing) error(404, "Playbook not found")
	const body = await readJsonObjectBody(request)
	const markdown = typeof body.markdown === "string" ? body.markdown : ""
	if (!markdown.trim()) error(400, "markdown must be a non-empty string")
	try {
		// Folder-based (orchestrator) playbooks expose their playbook.js as "markdown"; save it back
		// as the orchestrator script. Plain markdown playbooks save as a markdown override.
		const isOrchestrator = Boolean(existing.playbookDir)
		const saved: PlaybookDefinition = isOrchestrator
			? saveOrchestrator(id, markdown)
			: savePlaybookMarkdown(id, markdown)
		return json({ ...serializePlaybook(saved), markdown: getPlaybookMarkdown(id) ?? "" })
	} catch (err: unknown) {
		error(400, err instanceof Error ? err.message : String(err))
	}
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
