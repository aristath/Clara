import { json, error, type RequestEvent } from "$lib/server/http-kit"
import { readJsonObjectBody } from "$lib/server/http"
import { archiveAutomation } from "$lib/server/tools/automations"
import { throwAutomationHttpError } from "../../route"

export async function POST({ params, request }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	if (body.id !== undefined || body.restore !== undefined) {
		error(400, "id and restore must not be included in the request body")
	}
	try {
		return json(archiveAutomation({ id: params.id, expected_revision: body.expected_revision, restore: true }))
	} catch (cause) {
		throwAutomationHttpError(cause)
	}
}
