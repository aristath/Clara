import { songyaQuery, songyaWrite, type SongyaRecord } from "$lib/server/memory/songya"
import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { loadSettings } from "$lib/server/core/settings"
import { readJsonObjectBody } from "$lib/server/http"

export async function GET({ params, url }: RequestEvent) {
	const reply = await songyaQuery<{
		record: SongyaRecord | null
		diagnostics?: { path: string; message: string }[]
	}>(await loadSettings(), "read", {
		id: url?.searchParams.get("source") ? undefined : params.id,
		source: url?.searchParams.get("source") ?? undefined,
	})
	if (!reply.record && reply.diagnostics?.length)
		error(503, "Songya catalogue is incomplete; retry reading this record")
	if (!reply.record) error(404, "Memory not found")
	return json(reply.record)
}
export async function PATCH({ params, request }: RequestEvent) {
	return json(
		await songyaWrite(
			await loadSettings(),
			"save_memory",
			{ ...(await readJsonObjectBody(request)), id: params.id },
			request.headers.get("Idempotency-Key") ?? undefined,
		),
	)
}
