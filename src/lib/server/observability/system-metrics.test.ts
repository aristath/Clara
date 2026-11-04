import { afterEach, expect, it, vi } from "vitest"
import captured from "../../../../packages/system-telemetry/testdata/predecessor.json"
import { readSystemMetrics } from "./system-metrics"
import { trackSubconciousInference } from "../integrations/subconcious-activity"
const native = vi.hoisted(() => vi.fn())
vi.mock("./telemetry-engine", () => ({ telemetryQuery: native }))
afterEach(() => vi.resetAllMocks())
it("preserves the native response and adds Core's current private-inference activity", async () => {
	const { subconsciousActive: _, ...metrics } = captured.samples[0].value
	native.mockResolvedValue(metrics)
	const release = trackSubconciousInference()
	try {
		expect(await readSystemMetrics()).toEqual({ ...metrics, subconsciousActive: true })
	} finally {
		release()
	}
	expect(await readSystemMetrics()).toEqual({ ...metrics, subconsciousActive: true })
	native.mockResolvedValue({ ...metrics, sampledAt: metrics.sampledAt + 2000 })
	expect((await readSystemMetrics()).subconsciousActive).toBe(false)
	expect(native).toHaveBeenCalledWith("metrics")
})
