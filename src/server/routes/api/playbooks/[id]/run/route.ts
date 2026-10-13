import { error, type RequestEvent } from "$lib/server/http-kit"
import { DEFAULT_USER_ID } from "$lib/server/core/users"
import {
	cancelManualPlaybookRun,
	ManualPlaybookRunError,
	startManualPlaybookRun,
	streamManualPlaybookRun,
	streamManualPlaybookRunById,
} from "$lib/server/playbooks/manual-runs"
import { readOptionalJsonBody } from "$lib/server/http"

function requestUserId(event: RequestEvent): string {
	return typeof event.locals?.userId === "string" && event.locals.userId ? event.locals.userId : DEFAULT_USER_ID
}

async function requestBody(request: Request): Promise<unknown> {
	return readOptionalJsonBody(request)
}

function handleManualRunError(err: unknown): never {
	if (err instanceof ManualPlaybookRunError) error(err.status, err.message)
	throw err
}

export async function POST(event: RequestEvent) {
	try {
		const { playbookRunId } = await startManualPlaybookRun({
			playbookId: event.params.id,
			triggeringUserId: requestUserId(event),
			body: await requestBody(event.request),
		})
		return streamManualPlaybookRunById(playbookRunId, { "X-Playbook-Run-Id": playbookRunId })
	} catch (err) {
		handleManualRunError(err)
	}
}

export function DELETE({ params }: RequestEvent) {
	return new Response(null, { status: cancelManualPlaybookRun(params.id) ? 204 : 404 })
}

export function GET({ params }: RequestEvent) {
	return streamManualPlaybookRun(params.id)
}
