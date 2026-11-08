import { LIVE_RECEIPT_HEADER } from "@clara/shared"
import { playbookRunVisibleToUser } from "$lib/server/playbooks/access"
import { getAppHandle } from "$lib/server/core/app-store"
import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { DEFAULT_USER_ID } from "$lib/server/core/users"
import {
	activeStreamIdForPlaybook,
	cancelManualPlaybookRun,
	ManualPlaybookRunError,
	startManualPlaybookRun,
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
		if (event.request.headers.get(LIVE_RECEIPT_HEADER) === "1") return json({ playbookRunId })
		return streamManualPlaybookRunById(playbookRunId, { "X-Playbook-Run-Id": playbookRunId })
	} catch (err) {
		handleManualRunError(err)
	}
}

export function DELETE(event: RequestEvent) {
	const { params, url } = event
	const requestedRunId = (url.searchParams.get("runId") ?? "").trim()
	const expectedRunId = requestedRunId.length ? requestedRunId : undefined
	const activeId = expectedRunId ?? activeStreamIdForPlaybook(params.id)
	const record = activeId ? getAppHandle().getPlaybookRun(activeId) : null
	if (
		(expectedRunId && record?.playbookId !== params.id) ||
		(record && !playbookRunVisibleToUser(record, requestUserId(event)))
	)
		return new Response(null, { status: 404 })
	return new Response(null, { status: cancelManualPlaybookRun(params.id, expectedRunId) ? 204 : 404 })
}

export function GET(event: RequestEvent) {
	const { params, request } = event
	const id = activeStreamIdForPlaybook(params.id)
	const record = id ? getAppHandle().getPlaybookRun(id) : null
	const visibleId =
		record?.playbookId === params.id && playbookRunVisibleToUser(record, requestUserId(event)) ? id : null
	if (request.headers.get(LIVE_RECEIPT_HEADER) === "1") {
		return json({ playbookRunId: visibleId })
	}
	return visibleId ? streamManualPlaybookRunById(visibleId) : new Response(null, { status: 204 })
}
