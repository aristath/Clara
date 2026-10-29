import { json } from "$lib/server/http-kit"
import { readSystemMetrics } from "$lib/server/observability/system-metrics"
import { readGpuPower } from "$lib/server/observability/gpu-power"

export async function GET() {
	const [metrics, gpuPower] = await Promise.all([readSystemMetrics(), readGpuPower()])
	return json({ ...metrics, gpuPower }, { headers: { "Cache-Control": "no-store" } })
}
