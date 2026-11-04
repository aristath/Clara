import { expect, it, vi } from "vitest"
import { subscribeMeter, shutdownMeter } from "../audio/meters"
import { subscribeInputMeter, shutdownInputMeter } from "./input-meter"
vi.mock("../audio/meters", () => ({ subscribeMeter: vi.fn(), shutdownMeter: vi.fn() }))
it("keeps the input subscription interface while delegating native levels", () => {
	const listener = vi.fn(),
		close = vi.fn(),
		off = vi.fn()
	vi.mocked(subscribeMeter).mockReturnValue(off)
	expect(subscribeInputMeter("user-1", listener, close)).toBe(off)
	expect(subscribeMeter).toHaveBeenCalledWith("input", "user-1", listener, close)
	shutdownInputMeter()
	expect(shutdownMeter).toHaveBeenCalledWith("input")
})
