import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
	closeHttp: vi.fn<(callback: (err?: Error) => void) => void>(),
	startBackgroundServices: vi.fn(),
	stopPipeEdge: vi.fn<() => Promise<void>>(),
}))

vi.mock("@hono/node-server", () => ({
	serve: vi.fn(() => ({ close: mocks.closeHttp })),
}))
vi.mock("./app", () => ({ app: { fetch: vi.fn() } }))
vi.mock("./startup", () => ({ startBackgroundServices: mocks.startBackgroundServices }))
vi.mock("$lib/server/edge", () => ({ stopPipeEdge: mocks.stopPipeEdge }))

import { requestBodySizeLimit, startClaraServer } from "./runtime"

describe("Clara server runtime", () => {
	beforeEach(() => {
		vi.clearAllMocks()
		mocks.stopPipeEdge.mockResolvedValue()
		mocks.closeHttp.mockImplementation((callback) => callback())
	})

	it("stops the Pipe edge before closing HTTP", async () => {
		const handle = startClaraServer({ port: 3210, log: false })

		await handle.close()

		expect(mocks.stopPipeEdge).toHaveBeenCalledOnce()
		expect(mocks.closeHttp).toHaveBeenCalledOnce()
		expect(mocks.stopPipeEdge.mock.invocationCallOrder[0]).toBeLessThan(mocks.closeHttp.mock.invocationCallOrder[0])
	})

	it("shares one shutdown across repeated close calls", async () => {
		const handle = startClaraServer({ port: 3210, log: false })

		await Promise.all([handle.close(), handle.close()])

		expect(mocks.stopPipeEdge).toHaveBeenCalledOnce()
		expect(mocks.closeHttp).toHaveBeenCalledOnce()
	})

	it("lets the streaming attachment route enforce its own size limit", () => {
		expect(requestBodySizeLimit(new Request("http://localhost/api/chat/attachments", { method: "POST" }))).toBe(
			Number.POSITIVE_INFINITY,
		)
		expect(requestBodySizeLimit(new Request("http://localhost/api/chat", { method: "POST" }))).toBe(
			50 * 1024 * 1024,
		)
	})
})
