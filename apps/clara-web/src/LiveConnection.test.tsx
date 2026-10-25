// @vitest-environment jsdom
import { act } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { expect, it, vi } from "vitest"
import type { ActivityEnvelope } from "@clara/shared"
import { renderUi } from "@/test/render"
import { LiveRecovery } from "./LiveConnection"
const mocks = vi.hoisted(() => ({
	activity: null as null | ((event: ActivityEnvelope) => void),
	reset: null as null | (() => void),
}))
vi.mock("./live-client", () => ({
	live: {
		subscribeActivity: (callback: typeof mocks.activity) => {
			mocks.activity = callback
			return () => {
				mocks.activity = null
			}
		},
		subscribeReset: (callback: typeof mocks.reset) => {
			mocks.reset = callback
			return () => {
				mocks.reset = null
			}
		},
	},
}))
it("synchronizes unread state and visible history across devices using the existing activity stream", async () => {
	const client = new QueryClient()
	const invalidate = vi.spyOn(client, "invalidateQueries")
	const view = await renderUi(
		<QueryClientProvider client={client}>
			<LiveRecovery />
		</QueryClientProvider>,
	)
	act(() => mocks.activity?.({ seq: 1, ts: "now", type: "chat.read-state.updated", event: { sessionId: "chat" } }))
	expect(invalidate).toHaveBeenCalledWith({ queryKey: ["sessions"] })
	expect(invalidate).toHaveBeenCalledWith({ queryKey: ["session-messages", "chat"] })
	act(() => mocks.reset?.())
	expect(invalidate).toHaveBeenCalledWith()
	view.unmount()
	expect(mocks.activity).toBeNull()
	client.clear()
})
