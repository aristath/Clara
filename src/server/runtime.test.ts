import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
	closeHttp: vi.fn<(callback: (err?: Error) => void) => void>(),
	startBackgroundServices: vi.fn(),
	stopBackgroundServices: vi.fn<(drained: () => void) => Promise<void>>(),
}))

vi.mock("@hono/node-server", () => ({
	createAdaptorServer: vi.fn(() => ({ close: mocks.closeHttp, address: () => "fixture.sock" })),
}))
vi.mock("./app", () => ({ app: { fetch: vi.fn() } }))
vi.mock("./app-websockets", () => ({ attachAppWebSockets: vi.fn(() => vi.fn()) }))
vi.mock("./startup", () => ({
	startBackgroundServices: mocks.startBackgroundServices,
	stopBackgroundServices: mocks.stopBackgroundServices,
}))

import { requestBodySizeLimit, startClaraServer } from "./runtime"
import { listenPrivate } from "./private-listener"
vi.mock("./private-listener", () => ({ listenPrivate: vi.fn(() => Promise.resolve()) }))
vi.mock("../lib/server/core/auth-engine", () => ({ authCall: vi.fn() }))
import runtime from "../lib/server/core/runtime-config.ts"
import * as execution from "../lib/server/core/domain-client"

describe("Clara server runtime", () => {
	it("keeps controlled fixtures and native UI previews out of background execution", async () => {
		const handle = await startClaraServer({ backgroundServices: false, socketPath: "fixture.sock", log: false })
		await handle.close()
		expect(mocks.startBackgroundServices).not.toHaveBeenCalled()
		expect(mocks.stopBackgroundServices).not.toHaveBeenCalled()
	})
	it("keeps the private bind separate from the public mobile-proxy target", async () => {
		const handle = await startClaraServer({ socketPath: "fixture.sock", log: false })
		expect(listenPrivate).toHaveBeenLastCalledWith(handle.server, "fixture.sock")
		expect(mocks.startBackgroundServices).toHaveBeenCalledWith(runtime.server.port)
		await handle.close()
	})
	beforeEach(() => {
		vi.clearAllMocks()
		mocks.stopBackgroundServices.mockResolvedValue()
		mocks.closeHttp.mockImplementation((callback) => callback())
	})

	it("keeps the private callback listener alive until services finish settling", async () => {
		const handle = await startClaraServer({ socketPath: "fixture.sock", log: false })
		let drained!: () => void
		mocks.stopBackgroundServices.mockImplementation(
			() =>
				new Promise<void>((resolve) => {
					drained = resolve
				}),
		)
		const closing = handle.close()
		expect(mocks.closeHttp).not.toHaveBeenCalled()
		drained()
		await closing

		expect(mocks.stopBackgroundServices).toHaveBeenCalledOnce()
		expect(mocks.closeHttp).toHaveBeenCalledOnce()
		expect(mocks.closeHttp.mock.invocationCallOrder[0]).toBeGreaterThan(
			mocks.stopBackgroundServices.mock.invocationCallOrder[0],
		)
	})

	it("opens private callbacks before retrying an unavailable native lifetime", async () => {
		const register = vi.spyOn(execution, "registerExecutionHost")
		register
			.mockImplementationOnce(() => {
				expect(listenPrivate).toHaveBeenCalledOnce()
				throw new Error("Native execution owner is still starting")
			})
			.mockImplementation(() => undefined)
		const timer = vi.spyOn(globalThis, "setTimeout")
		let handle: Awaited<ReturnType<typeof startClaraServer>> | undefined
		try {
			handle = await startClaraServer({ socketPath: "fixture.sock", log: false })
			expect(mocks.startBackgroundServices).not.toHaveBeenCalled()
			const retry = timer.mock.calls.find(([, delay]) => delay === 250)?.[0]
			expect(retry).toBeTypeOf("function")
			;(retry as () => void)()
			expect(register).toHaveBeenCalledTimes(2)
			expect(mocks.startBackgroundServices).toHaveBeenCalledOnce()
		} finally {
			await handle?.close()
			register.mockRestore()
			timer.mockRestore()
		}
	})

	it("shares one shutdown across repeated close calls", async () => {
		const handle = await startClaraServer({ socketPath: "fixture.sock", log: false })

		await Promise.all([handle.close(), handle.close()])

		expect(mocks.stopBackgroundServices).toHaveBeenCalledOnce()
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
