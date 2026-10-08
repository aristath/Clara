import { expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({ subscribe: vi.fn(), off: vi.fn() }))
vi.mock("$lib/server/integrations/playback-meter", () => ({ subscribePlaybackMeter: mocks.subscribe }))
import { GET } from "./route"

it("streams levels and releases the host monitor when the request aborts", async () => {
	mocks.subscribe.mockImplementation((_user, listener: (level: { peak: number; available: boolean }) => void) => {
		listener({ peak: 0.5, available: true })
		return mocks.off
	})
	const controller = new AbortController()
	const response = GET({
		request: new Request("http://localhost/api/audio/level", { signal: controller.signal }),
	} as Parameters<typeof GET>[0])
	expect(response.headers.get("content-type")).toBe("text/event-stream")
	const reader = response.body!.getReader()
	expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: {"peak":0.5,"available":true}\n\n')
	controller.abort()
	expect(mocks.off).toHaveBeenCalledOnce()
	expect((await reader.read()).done).toBe(true)
})

it("releases the monitor when a client cancels its reader", async () => {
	mocks.off.mockClear()
	mocks.subscribe.mockReturnValue(mocks.off)
	const response = GET({ request: new Request("http://localhost/api/audio/level") } as Parameters<typeof GET>[0])
	await response.body!.cancel()
	expect(mocks.off).toHaveBeenCalledOnce()
})
