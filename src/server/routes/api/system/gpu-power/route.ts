import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { setGpuTurbo } from "$lib/server/observability/gpu-power"

export async function POST({ request }: RequestEvent) {
	const body = (await request.json().catch(() => null)) as { turbo?: unknown } | null
	if (!body || typeof body.turbo !== "boolean") error(400, "Expected a boolean turbo setting")
	try {
		return json(await setGpuTurbo(body.turbo), { headers: { "Cache-Control": "no-store" } })
	} catch {
		error(503, "GPU power control is unavailable. Please retry.")
	}
}
