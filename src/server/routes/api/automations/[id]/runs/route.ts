import { json, error, type RequestEvent } from "$lib/server/http-kit"
import { automationHistory, getAutomation } from "$lib/server/tools/automations"
import { throwAutomationHttpError } from "../../route"

export function GET({ params, url }: RequestEvent) {
	const rawLimit = url.searchParams.get("limit")
	const limit = rawLimit === null ? 50 : Number(rawLimit)
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) error(400, "limit must be from 1 through 500")
	try {
		getAutomation(params.id)
		return json({
			runs: automationHistory({ id: params.id, limit, after_id: url.searchParams.get("after_id") ?? undefined }),
		})
	} catch (cause) {
		throwAutomationHttpError(cause)
	}
}
