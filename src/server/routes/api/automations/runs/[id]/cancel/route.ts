import { cancelAutomationRun } from "$lib/server/automations/evaluator"
import { json, error, type RequestEvent } from "$lib/server/http-kit"
import { readJsonObjectBody } from "$lib/server/http"
import { publicAutomationRun } from "$lib/server/tools/automations"
import { throwAutomationHttpError } from "../../../route"

export async function POST({ params, request, locals }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	if (Object.keys(body).length > 0) error(400, "cancellation body must be empty")
	try {
		const run = cancelAutomationRun(params.id, `user:${locals.userId}:web`)
		return json(publicAutomationRun(run, locals.userId))
	} catch (cause) {
		throwAutomationHttpError(cause)
	}
}
