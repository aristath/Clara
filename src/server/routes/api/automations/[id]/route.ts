import { json, error, type RequestEvent } from "$lib/server/http-kit"
import { readJsonObjectBody } from "$lib/server/http"
import { archiveAutomation, changeAutomation, getAutomation } from "$lib/server/tools/automations"
import { throwAutomationHttpError } from "../route"

export function GET({ params }: RequestEvent) {
	try {
		return json(getAutomation(params.id))
	} catch (cause) {
		throwAutomationHttpError(cause)
	}
}

export async function PATCH({ params, request }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	if (body.id !== undefined) error(400, "id must not be included in the request body")
	try {
		return json(await changeAutomation({ ...body, id: params.id }))
	} catch (cause) {
		throwAutomationHttpError(cause)
	}
}

export function DELETE({ params, url }: RequestEvent) {
	const revision = Number(url.searchParams.get("expected_revision"))
	if (!Number.isSafeInteger(revision) || revision < 1) error(400, "expected_revision must be a positive integer")
	try {
		return json(archiveAutomation({ id: params.id, expected_revision: revision }))
	} catch (cause) {
		throwAutomationHttpError(cause)
	}
}
