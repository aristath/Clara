import { afterEach, expect, it, vi } from "vitest"
import { GoTransportError } from "../core/go-engine"
import { telemetryQuery } from "./telemetry-engine"
const asyncQuery = vi.hoisted(() => vi.fn())
vi.mock("../core/go-engine", async (original) => ({
	...(await original<typeof import("../core/go-engine")>()),
	createGoQuery: () => ({ async: asyncQuery }),
}))
afterEach(() => vi.resetAllMocks())
it.each(["metrics", "status", "start"] as const)("recovers a %s read once after owner loss", async (kind) => {
	asyncQuery.mockRejectedValueOnce(new GoTransportError("owner lost")).mockResolvedValueOnce({ ready: true })
	expect(await telemetryQuery(kind === "status" ? "power" : kind, kind === "status" ? "status" : undefined)).toEqual({
		ready: true,
	})
	expect(asyncQuery).toHaveBeenCalledTimes(2)
	expect(asyncQuery.mock.calls[0]).toEqual(asyncQuery.mock.calls[1])
})
it.each(["normal", "turbo"] as const)("never replays a dispatched %s request after a lost reply", async (action) => {
	asyncQuery.mockRejectedValue(new GoTransportError("owner lost"))
	await expect(telemetryQuery("power", action)).rejects.toThrow("owner lost")
	expect(asyncQuery).toHaveBeenCalledTimes(1)
})
it("keeps domain errors distinct from transport recovery", async () => {
	asyncQuery.mockRejectedValue(new Error("bad source"))
	await expect(telemetryQuery("metrics")).rejects.toThrow("bad source")
	expect(asyncQuery).toHaveBeenCalledTimes(1)
})
