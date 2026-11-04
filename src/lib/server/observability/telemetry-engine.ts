import { join } from "node:path"
import { appRoot } from "../core/app-root"
import runtime from "../core/runtime-config"
import { createGoQuery, GoTransportError } from "../core/go-engine"

const query = createGoQuery(
	() => join(appRoot(), ".bin/system-telemetry"),
	() => join(appRoot(), "scripts/go-store-worker.mjs"),
)

export async function telemetryQuery<T>(
	op: "start" | "metrics" | "power",
	action?: "status" | "normal" | "turbo",
): Promise<T> {
	const request = {
		op,
		action,
		config: {
			intelMetricsPaths: runtime.intelMetricsPaths,
			intelHelper: join(appRoot(), "scripts/clara-intel-metrics.py"),
		},
	}
	try {
		return await query.async<T>(request)
	} catch (error) {
		// Reads can recover after owner loss. Never repeat a dispatched power write.
		if ((op !== "power" || action === "status") && error instanceof GoTransportError && error.recoverable)
			return await query.async<T>(request)
		throw error
	}
}
