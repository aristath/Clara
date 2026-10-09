import { expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({ start: vi.fn(), cloudflare: vi.fn(), stopCloudflare: vi.fn() }))
vi.mock("$lib/server/core/settings", () => ({ loadDeviceSettings: () => ({ pipe: { enabled: true, port: 12345 } }) }))
vi.mock("./pipe-server", () => ({ startPipeServer: mocks.start, PIPE_DEFAULT_PORT: 4100 }))
vi.mock("./cloudflare-proxy", () => ({
	cloudflareProxyState: () => ({ running: false }),
	startCloudflareProxy: mocks.cloudflare,
	stopCloudflareProxy: mocks.stopCloudflare,
	publicCloudflarePipeUrl: vi.fn(),
	loadCloudflareProxyConfig: vi.fn(),
}))
import { pipeState, startPipeEdge, stopPipeEdge } from "./index"

it("closes a Pipe listener which finishes starting after shutdown began", async () => {
	let ready!: (server: { port: number; close: () => Promise<void> }) => void
	mocks.start.mockImplementation(
		() =>
			new Promise((resolve) => {
				ready = resolve
			}),
	)
	const close = vi.fn(() => Promise.resolve())
	startPipeEdge()
	startPipeEdge()
	expect(mocks.start).toHaveBeenCalledOnce()
	const closing = stopPipeEdge()
	ready({ port: 12345, close })
	await closing
	expect(close).toHaveBeenCalledOnce()
	expect(mocks.cloudflare).not.toHaveBeenCalled()
	expect(mocks.stopCloudflare).toHaveBeenCalledOnce()
	expect(pipeState().running).toBe(false)
})
