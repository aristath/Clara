import { json, error, type RequestEvent } from "$lib/server/http-kit"
import { openAutomationRuns } from "$lib/server/tools/automations"
import { throwAutomationHttpError } from "../route"

export function GET({ url, locals }: RequestEvent) {
	const deviceId = optionalPositiveInteger(url.searchParams.get("device_id"), "device_id")
	const limit = optionalPositiveInteger(url.searchParams.get("limit"), "limit") ?? 100
	if (limit > 500) error(400, "limit must be from 1 through 500")
	try {
		return json({
			runs: openAutomationRuns({ device_id: deviceId, limit }, locals.userId),
		})
	} catch (cause) {
		throwAutomationHttpError(cause)
	}
}

function optionalPositiveInteger(value: string | null, field: string): number | undefined {
	if (value === null) return undefined
	const parsed = Number(value)
	if (!Number.isSafeInteger(parsed) || parsed < 1) error(400, `${field} must be a positive integer`)
	return parsed
}
