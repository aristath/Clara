import { afterEach, describe, expect, it, vi } from "vitest"
import type { MCPClientHandle } from "../integrations/mcp"
import type { MCPPoolLease } from "../integrations/mcp-pool"
import { currentRoomWeather, RoomWeather } from "./weather"
import { callMCPResult } from "../integrations/mcp"

vi.mock("../integrations/mcp", () => ({ callMCPResult: vi.fn() }))

afterEach(() => vi.useRealTimers())
function lease(callTool: (...args: Parameters<typeof callMCPResult>) => unknown): MCPPoolLease {
	vi.mocked(callMCPResult).mockImplementation((...args) => callTool(...args) as ReturnType<typeof callMCPResult>)
	const handles = [
		{
			name: "weather",
			tools: [{ name: "get_weather_details", inputSchema: {} }],
			generation: "weather",
		} as unknown as MCPClientHandle,
	]
	return {
		handles: () => handles,
		states: () => [],
		ensureConnected: () => Promise.resolve(null),
		release: () => Promise.resolve(),
	}
}
function result(data: object) {
	return { textParts: [JSON.stringify(data)] }
}

describe("room weather", () => {
	it("uses the installed MCP schema, validates observation time and emits only one current line", async () => {
		const callTool = vi.fn(() =>
			Promise.resolve(
				result({ time: new Date().toISOString(), temperature_c: 14, weather_description: "Overcast\nclouds" }),
			),
		)
		const pool = lease(callTool)
		expect(await currentRoomWeather(pool)).toBe("14°C, Overcast clouds")
		expect(await currentRoomWeather(pool)).toBe("14°C, Overcast clouds")
		expect(callTool).toHaveBeenCalledTimes(1)
		expect(callTool).toHaveBeenCalledWith(
			expect.objectContaining({ name: "weather" }),
			"get_weather_details",
			{ city: "Corinth", include_forecast: false },
			expect.any(AbortSignal),
		)
	})
	it("omits unavailable, erroneous, malformed and stale weather without leaking errors", async () => {
		expect(await currentRoomWeather()).toBeUndefined()
		for (const response of [
			result({ error: "weather API unavailable" }),
			{ isError: true },
			result({ time: "invalid", temperature_c: 12, weather_description: "cloudy" }),
			result({ time: "2020-01-01T00:00", temperature_c: 12, weather_description: "cloudy" }),
			{ textParts: ["Not JSON"] },
		])
			expect(await currentRoomWeather(lease(vi.fn(() => Promise.resolve(response))))).toBeUndefined()
	})
	it("coalesces requests, bounds a hung loader and does not accept a late result", async () => {
		vi.useFakeTimers()
		let finish!: (value: { line: string; observedAt: number }) => void
		let aborted = false
		const load = vi.fn((signal: AbortSignal) => {
			signal.addEventListener("abort", () => {
				aborted = true
			})
			return new Promise<{ line: string; observedAt: number }>((resolve) => {
				finish = resolve
			})
		})
		const cache = new RoomWeather(load)
		const first = cache.current(),
			second = cache.current()
		await vi.advanceTimersByTimeAsync(2_001)
		expect(await first).toBeUndefined()
		expect(await second).toBeUndefined()
		expect(aborted).toBe(true)
		expect(load).toHaveBeenCalledTimes(1)
		finish({ line: "late", observedAt: Date.now() })
		expect(await cache.current()).toBeUndefined()
	})
	it("expires cached data and never serves it after a failed refresh", async () => {
		let now = Date.now()
		const load = vi
			.fn()
			.mockResolvedValueOnce({ line: "14°C, overcast", observedAt: now })
			.mockRejectedValue(new Error("offline"))
		const cache = new RoomWeather(load, () => now)
		expect(await cache.current()).toBe("14°C, overcast")
		now += 10 * 60_000 + 1
		expect(await cache.current()).toBeUndefined()
		expect(await cache.current()).toBeUndefined()
		expect(load).toHaveBeenCalledTimes(2)
		now += 60_001
		expect(await cache.current()).toBeUndefined()
		expect(load).toHaveBeenCalledTimes(3)
	})
})
