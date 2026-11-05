import { songyaQuery, songyaOwners, songyaWrite } from "$lib/server/memory/songya"
import { json, type RequestEvent } from "$lib/server/http-kit"
import { loadSettings } from "$lib/server/core/settings"
import { boundedQueryInteger, readJsonObjectBody } from "$lib/server/http"

export async function GET({ url }: RequestEvent) {
	const settings = await loadSettings()
	const user = url.searchParams.get("user")
	return json(
		await songyaQuery(settings, "list", {
			text: url.searchParams.get("q") ?? undefined,
			kind: url.searchParams.get("kind") ?? "memories",
			owners: user ? [user] : songyaOwners(),
			limit: boundedQueryInteger(url.searchParams.get("limit"), "limit", 25, 1, 100),
			offset: boundedQueryInteger(url.searchParams.get("offset"), "offset", 0, 0, Number.MAX_SAFE_INTEGER),
		}),
	)
}
export async function POST({ request }: RequestEvent) {
	return json(
		await songyaWrite(
			await loadSettings(),
			"save_memory",
			await readJsonObjectBody(request),
			request.headers.get("Idempotency-Key") ?? undefined,
		),
		{ status: 201 },
	)
}
