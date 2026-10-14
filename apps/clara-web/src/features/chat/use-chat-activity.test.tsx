// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { act } from "react"
import { renderUi, type RenderResult } from "@/test/render"
import { useChatActivity, type ChatActivity } from "./use-chat-activity"

const mocks = vi.hoisted(() => ({
	updated: vi.fn(),
	unsubscribe: vi.fn(),
	callback: null as null | ((event: import("@clara/shared").ActivityEnvelope) => void),
	reset: null as null | (() => void),
}))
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
let seq: number
beforeEach(() => {
	vi.clearAllMocks()
	seq = 0
})
afterEach(() => view?.unmount())
function Probe() {
	const activity = useChatActivity(mocks.updated)
	return <output>{JSON.stringify(activity)}</output>
}
function state(): Record<string, ChatActivity> {
	return JSON.parse(view?.container.querySelector("output")?.textContent ?? "{}") as Record<string, ChatActivity>
}
async function emit(type: string, event: Record<string, unknown>) {
	await act(async () => {
		mocks.callback?.({ seq: ++seq, ts: "now", type, event })
		await Promise.resolve()
	})
}

it("tracks reasoning, tools and completion independently for each run and conversation", async () => {
	view = await renderUi(<Probe />)
	await emit("llm.first_token", { sessionId: "a", runId: "run-a", channel: "reasoning" })
	await emit("tool.call.started", { sessionId: "b", runId: "run-b", name: "spawn_agent" })
	expect(state()).toEqual({
		a: { runId: "run-a", label: "Thinking..." },
		b: { runId: "run-b", label: "Running spawn_agent..." },
	})
	await emit("chat.finished", { sessionId: "a", runId: "run-a" })
	expect(state().a.label).toBe("")
	expect(state().b.label).toBe("Running spawn_agent...")
})

it("notifies message updates without confusing an old job with the active run's phase", async () => {
	view = await renderUi(<Probe />)
	await emit("llm.token", { sessionId: "a", runId: "current", channel: "reasoning" })
	await emit("chat.message.updated", { sessionId: "a", runId: "old", messageId: 2 })
	expect(mocks.updated).toHaveBeenCalledWith("a")
	expect(state().a).toEqual({ runId: "current", label: "Thinking..." })
})

it("clears old phases on resynchronization and releases its local subscription", async () => {
	view = await renderUi(<Probe />)
	await emit("llm.token", { sessionId: "a", runId: "run-a", channel: "content" })
	act(() => {
		mocks.reset?.()
	})
	expect(state()).toEqual({})
	view.unmount()
	expect(mocks.unsubscribe).toHaveBeenCalledOnce()
})
