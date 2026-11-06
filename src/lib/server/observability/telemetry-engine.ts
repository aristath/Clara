import { join } from "node:path"
import { appRoot } from "../core/app-root"
import runtime from "../core/runtime-config"
import { decodeGoReply, GoTransportError } from "../core/go-engine"
import { domainTransport, type DomainReply } from "../core/domain-client"

async function query<T>(request: Record<string, unknown>): Promise<T> {
	const reply = await domainTransport.async<DomainReply<T>>({ domain: "telemetry", request })
	return decodeGoReply({ ...reply, value: reply.result })
}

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
		return await query<T>(request)
	} catch (error) {
		// Reads can recover after owner loss. Never repeat a dispatched power write.
		if ((op !== "power" || action === "status") && error instanceof GoTransportError && error.recoverable)
			return await query<T>(request)
		throw error
	}
}
