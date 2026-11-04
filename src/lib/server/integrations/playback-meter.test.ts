import { expect, it, vi } from "vitest"
import { subscribeMeter, shutdownMeter } from "../audio/meters"
import { subscribePlaybackMeter, shutdownPlaybackMeter } from "./playback-meter"
vi.mock("../audio/meters", () => ({ subscribeMeter: vi.fn(), shutdownMeter: vi.fn() }))
it("keeps the playback subscription interface while delegating native levels", () => {
	const listener = vi.fn(),
		close = vi.fn(),
		off = vi.fn()
	vi.mocked(subscribeMeter).mockReturnValue(off)
	expect(subscribePlaybackMeter("user-1", listener, close)).toBe(off)
	expect(subscribeMeter).toHaveBeenCalledWith("output", "user-1", listener, close)
	shutdownPlaybackMeter()
	expect(shutdownMeter).toHaveBeenCalledWith("output")
})
