import { json } from "$lib/server/http-kit"
import { readSystemMetrics } from "$lib/server/observability/system-metrics"

export async function GET() {
	return json(await readSystemMetrics(), { headers: { "Cache-Control": "no-store" } })
}
