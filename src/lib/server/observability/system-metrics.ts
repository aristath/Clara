import type { SystemMetrics } from "@clara/shared"
import { subconciousActive } from "../integrations/subconcious-activity"
import { telemetryQuery } from "./telemetry-engine"

let sampledAt: number | undefined
let activity = false

export async function readSystemMetrics(): Promise<SystemMetrics> {
	const metrics = await telemetryQuery<Omit<SystemMetrics, "subconsciousActive">>("metrics")
	if (metrics.sampledAt !== sampledAt) {
		sampledAt = metrics.sampledAt
		activity = subconciousActive()
	}
	return { ...metrics, subconsciousActive: activity }
}
