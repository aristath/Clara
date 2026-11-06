import type { SystemMetrics } from "@clara/shared"
import { telemetryQuery } from "./telemetry-engine"

export const readSystemMetrics = (): Promise<SystemMetrics> => telemetryQuery("metrics")
