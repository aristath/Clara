// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { act } from "react"
import { renderUi, type RenderResult } from "@/test/render"
import { useChatActivity, type ChatActivity } from "./use-chat-activity"

const mocks = vi.hoisted(() => ({ open: vi.fn(), updated: vi.fn() }))
vi.mock("@/client", () => ({ clara: { activity: { openStream: mocks.open } } }))
let view: RenderResult | undefined
let controller: ReadableStreamDefaultController<Uint8Array>
let seq: number
beforeEach(() => {
	vi.clearAllMocks()
	seq = 0
	mocks.open.mockImplementation((_cursor: number, signal: AbortSignal) => {
		const body = new ReadableStream<Uint8Array>({
			start(next) {
				controller = next
			},
		})
		const current = controller
		signal.addEventListener(
			"abort",
			() => {
				try {
					current.close()
				} catch {
					/* A completed connection is already closed. */
				}
			},
			{ once: true },
		)
		return Promise.resolve(body)
	})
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
		controller.enqueue(
			new TextEncoder().encode(
				`data: ${JSON.stringify({ seq: ++seq, ts: new Date().toISOString(), type, event })}\n\n`,
			),
		)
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

it("reconnects with its event cursor after a connection ends", async () => {
	view = await renderUi(<Probe />)
	await emit("llm.token", { sessionId: "a", runId: "run-a", channel: "content" })
	await act(async () => {
		controller.close()
		await new Promise((resolve) => setTimeout(resolve, 1100))
	})
	expect(mocks.open).toHaveBeenLastCalledWith(1, expect.any(AbortSignal))
})
