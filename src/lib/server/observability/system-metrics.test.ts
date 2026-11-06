import { expect, it, vi } from "vitest"
import captured from "../../../../packages/system-telemetry/testdata/predecessor.json"
import { readSystemMetrics } from "./system-metrics"
const native = vi.hoisted(() => vi.fn())
vi.mock("./telemetry-engine", () => ({ telemetryQuery: native }))
it("returns the native sample and activity without another projection or cache", async () => {
	const metrics = captured.samples[0].value
	native.mockResolvedValue(metrics)
	expect(await readSystemMetrics()).toBe(metrics)
	expect(native).toHaveBeenCalledWith("metrics")
})
