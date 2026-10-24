import { errorMessage } from "@clara/shared"
import { json, error, type RequestEvent } from "$lib/server/http-kit"
import { readJsonObjectBody } from "$lib/server/http"
import { addAutomation, queryAutomations } from "$lib/server/tools/automations"

export function GET({ url }: RequestEvent) {
	const archived = url.searchParams.get("archived") ?? "active"
	if (!new Set(["active", "archived", "all"]).has(archived)) {
		error(400, "archived must be active, archived, or all")
	}
	try {
		return json({
			automations: queryAutomations({
				query: url.searchParams.get("q") ?? undefined,
				archived,
			}),
		})
	} catch (cause) {
		throwAutomationHttpError(cause)
	}
}

export async function POST({ request }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	try {
		return json(addAutomation(body), { status: 201 })
	} catch (cause) {
		throwAutomationHttpError(cause)
	}
}

export function throwAutomationHttpError(cause: unknown): never {
	const message = errorMessage(cause, "Invalid automation")
	if (message === "automation_not_found") error(404, message)
	if (message === "automation_run_not_found") error(404, message)
	if (
		message === "automation_revision_conflict" ||
		message === "automation_archived" ||
		message === "automation_run_not_approvable" ||
		message === "automation_run_not_deniable" ||
		message === "automation_run_not_cancellable" ||
		message === "automation_run_already_completed"
	)
		error(409, message)
	error(400, message)
}
