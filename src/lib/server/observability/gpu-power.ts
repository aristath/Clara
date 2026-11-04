import type { SystemGpuPower } from "@clara/shared"
import { telemetryQuery } from "./telemetry-engine"

export async function readGpuPower(): Promise<SystemGpuPower | null> {
	try {
		return await telemetryQuery<SystemGpuPower>("power", "status")
	} catch {
		return null
	}
}

export const setGpuTurbo = (turbo: boolean): Promise<SystemGpuPower> =>
	telemetryQuery("power", turbo ? "turbo" : "normal")
