// @vitest-environment jsdom
import { act } from "react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { ClaraPresence } from "./ClaraPresence"
const mocks = vi.hoisted(() => ({
	get: vi.fn(),
	unsubscribe: vi.fn(),
	callback: null as null | ((event: import("@clara/shared").ActivityEnvelope) => void),
	reset: null as null | (() => void),
}))
vi.mock("@/client", () => ({ clara: { status: { get: mocks.get } } }))
vi.mock("@/live-client", () => ({
	live: {
		subscribeActivity: (callback: typeof mocks.callback) => {
			mocks.callback = callback
			return mocks.unsubscribe
		},
		subscribeReset: (callback: () => void) => {
			mocks.reset = callback
			return () => {
				/* Local fixture callback. */
			}
		},
	},
}))
let view: RenderResult | undefined
beforeEach(() => vi.clearAllMocks())
afterEach(() => view?.unmount())
async function emit(text: string, updatedAt: number) {
	await act(async () => {
		mocks.callback?.({ seq: 1, ts: "now", type: "status.updated", event: { status: { text, updatedAt } } })
		await Promise.resolve()
	})
}

it("shows persisted and live presence and releases its local subscription", async () => {
	mocks.get.mockResolvedValue({ status: { text: "Reading", updatedAt: 10 } })
	view = await renderUi(<ClaraPresence />)
	await act(async () => {
		await Promise.resolve()
	})
	expect(view.container.querySelector("[role=status]")?.textContent).toBe("Reading")
	await emit("Thinking", 20)
	expect(view.container.querySelector("[role=status]")?.textContent).toBe("Thinking")
	view.unmount()
	expect(mocks.unsubscribe).toHaveBeenCalledOnce()
})
it("rejects stale replay and reloads authoritative presence on restart", async () => {
	mocks.get.mockResolvedValue({ status: { text: "Current", updatedAt: 30 } })
	view = await renderUi(<ClaraPresence />)
	await act(async () => {
		await Promise.resolve()
	})
	await emit("Old", 10)
	expect(view.container.querySelector("[role=status]")?.textContent).toBe("Current")
	mocks.get.mockResolvedValue({ status: { text: "After restart", updatedAt: 20 } })
	await act(async () => {
		mocks.reset?.()
		await Promise.resolve()
	})
	expect(view.container.querySelector("[role=status]")?.textContent).toBe("After restart")
})
