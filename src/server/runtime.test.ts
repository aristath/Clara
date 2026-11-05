import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
	closeHttp: vi.fn<(callback: (err?: Error) => void) => void>(),
	startBackgroundServices: vi.fn(),
	stopBackgroundServices: vi.fn<() => Promise<void>>(),
}))

vi.mock("@hono/node-server", () => ({
	serve: vi.fn(() => ({ close: mocks.closeHttp })),
}))
vi.mock("./app", () => ({ app: { fetch: vi.fn() } }))
vi.mock("./app-websockets", () => ({ attachAppWebSockets: vi.fn(() => vi.fn()) }))
vi.mock("./startup", () => ({
	startBackgroundServices: mocks.startBackgroundServices,
	stopBackgroundServices: mocks.stopBackgroundServices,
}))

import { requestBodySizeLimit, startClaraServer } from "./runtime"
import { serve } from "@hono/node-server"
import runtime from "../lib/server/core/runtime-config.ts"

describe("Clara server runtime", () => {
	it("keeps controlled fixtures and native UI previews out of background execution", async () => {
		const handle = startClaraServer({ backgroundServices: false, port: 3212, log: false })
		await handle.close()
		expect(mocks.startBackgroundServices).not.toHaveBeenCalled()
		expect(mocks.stopBackgroundServices).not.toHaveBeenCalled()
	})
	it("keeps the private bind separate from the public mobile-proxy target", async () => {
		const handle = startClaraServer({ legacyProxyMode: true, port: 3212, log: false })
		expect(vi.mocked(serve).mock.calls.at(-1)?.[0]).toMatchObject({ port: 3212, hostname: "127.0.0.1" })
		expect(mocks.startBackgroundServices).toHaveBeenCalledWith(runtime.server.port)
		await handle.close()
	})
	beforeEach(() => {
		vi.clearAllMocks()
		mocks.stopBackgroundServices.mockResolvedValue()
		mocks.closeHttp.mockImplementation((callback) => callback())
	})

	it("closes HTTP admission before draining services", async () => {
		const handle = startClaraServer({ port: 3210, log: false })
		expect(mocks.startBackgroundServices).toHaveBeenCalledWith(3210)

		await handle.close()

		expect(mocks.stopBackgroundServices).toHaveBeenCalledOnce()
		expect(mocks.closeHttp).toHaveBeenCalledOnce()
		expect(mocks.closeHttp.mock.invocationCallOrder[0]).toBeLessThan(
			mocks.stopBackgroundServices.mock.invocationCallOrder[0],
		)
	})

	it("shares one shutdown across repeated close calls", async () => {
		const handle = startClaraServer({ port: 3210, log: false })

		await Promise.all([handle.close(), handle.close()])

		expect(mocks.stopBackgroundServices).toHaveBeenCalledOnce()
		expect(mocks.closeHttp).toHaveBeenCalledOnce()
	})

	it("serves the development API without starting background services", async () => {
		const handle = startClaraServer({ port: 3000, log: false, backgroundServices: false })
		expect(mocks.startBackgroundServices).not.toHaveBeenCalled()
		await handle.close()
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
