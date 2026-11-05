import { execFileSync } from "node:child_process"
import { expect, it, vi } from "vitest"
import { telemetryQuery } from "./telemetry-engine"
import type { SystemMetrics } from "@clara/shared"
import { GET } from "../../../server/routes/api/system/metrics/route"
function owner() {
	const rows = execFileSync("ps", ["-o", "pid=,args=", "--ppid", String(process.pid)], { encoding: "utf8" }).split(
		"\n",
	)
	const row = rows.find((line) => line.trim().endsWith("/.bin/system-telemetry"))
	if (!row) throw new Error("Native telemetry owner missing")
	return Number(row.trim().split(/\s+/)[0])
}
it("replaces an actually interrupted owner and keeps native metrics usable", async () => {
	const first = await telemetryQuery<SystemMetrics>("metrics")
	expect(Array.isArray(first.gpus)).toBe(true)
	for (const signal of ["SIGKILL", "SIGTERM"] as const) {
		const before = owner()
		const reading = telemetryQuery<SystemMetrics>("metrics")
		process.kill(before, signal)
		await reading
		await vi.waitFor(
			async () => {
				const result = await telemetryQuery<SystemMetrics>("metrics")
				expect(result.sampledAt).toBeGreaterThan(0)
				expect(Array.isArray(result.gpus)).toBe(true)
				expect(owner()).not.toBe(before)
			},
			{ timeout: 10_000 },
		)
	}
	const response = await GET()
	expect(response.headers.get("cache-control")).toBe("no-store")
	const metrics = (await response.json()) as SystemMetrics
	expect(typeof metrics.subconsciousActive).toBe("boolean")
	expect(Array.isArray(metrics.gpus)).toBe(true)
	expect(metrics.gpuPower === null || typeof metrics.gpuPower?.powerLimitWatts === "number").toBe(true)
}, 20000)
