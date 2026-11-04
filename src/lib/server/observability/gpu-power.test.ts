import { afterEach, expect, it, vi } from "vitest"
import { readGpuPower, setGpuTurbo } from "./gpu-power"
const native = vi.hoisted(() => vi.fn())
vi.mock("./telemetry-engine", () => ({ telemetryQuery: native }))
afterEach(() => vi.resetAllMocks())
it("routes only status, normal and turbo through the native owner", async () => {
	const status = {
		gpuId: "0000:01:00.0",
		powerLimitWatts: 275,
		normalPowerLimitWatts: 275,
		turboPowerLimitWatts: 350,
	}
	native.mockResolvedValue(status)
	expect(await readGpuPower()).toEqual(status)
	await setGpuTurbo(true)
	await setGpuTurbo(false)
	expect(native.mock.calls).toEqual([
		["power", "status"],
		["power", "turbo"],
		["power", "normal"],
	])
})
it("hides unavailable status and propagates a failed write", async () => {
	native.mockRejectedValue(new Error("GPU power control failed"))
	expect(await readGpuPower()).toBeNull()
	await expect(setGpuTurbo(true)).rejects.toThrow("failed")
})
