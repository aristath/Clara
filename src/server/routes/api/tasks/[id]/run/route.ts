import { error, type RequestEvent } from "$lib/server/http-kit"
import { DEFAULT_USER_ID } from "$lib/server/core/users"
import {
	cancelManualTaskRun,
	ManualTaskRunError,
	startManualTaskRun,
	streamManualTaskRun,
	streamManualTaskRunById,
} from "$lib/server/tasks/manual-runs"
import { readOptionalJsonBody } from "$lib/server/http"

function requestUserId(event: RequestEvent): string {
	return typeof event.locals?.userId === "string" && event.locals.userId ? event.locals.userId : DEFAULT_USER_ID
}

async function requestBody(request: Request): Promise<unknown> {
	return readOptionalJsonBody(request)
}

function handleManualRunError(err: unknown): never {
	if (err instanceof ManualTaskRunError) error(err.status, err.message)
	throw err
}

export async function POST(event: RequestEvent) {
	try {
		const { taskRunId } = await startManualTaskRun({
			taskId: event.params.id!,
			triggeringUserId: requestUserId(event),
			body: await requestBody(event.request),
		})
		return streamManualTaskRunById(taskRunId, { "X-Task-Run-Id": taskRunId })
	} catch (err) {
		handleManualRunError(err)
	}
}

export function DELETE({ params }: RequestEvent) {
	return new Response(null, { status: cancelManualTaskRun(params.id!) ? 204 : 404 })
}

export function GET({ params }: RequestEvent) {
	return streamManualTaskRun(params.id!)
}
