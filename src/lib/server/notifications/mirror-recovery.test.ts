import { afterEach, describe, it, expect, vi } from "vitest"
import type { ChatRun, ChatRunStatus } from "../chat/run-state"
const hooks = vi.hoisted(() => ({
	listener: undefined as ((run: ChatRun, status: ChatRunStatus, error?: string) => void) | undefined,
	enqueue: vi.fn(() => 1),
}))
vi.mock("../chat/run-state", () => ({
	onChatRunComplete: (listener: typeof hooks.listener) => {
		hooks.listener = listener
		return () => {
			hooks.listener = undefined
		}
	},
}))
vi.mock("./store", () => ({ enqueueMobileNotification: hooks.enqueue }))
import { registerMobileNotificationMirror, unregisterMobileNotificationMirror } from "./chat-mirror"
import { chatStore } from "../chat/file-store"
import { fixtureSession } from "../chat/file-test-support"
import { runWithUserContext, currentUserId } from "../core/users"
afterEach(() => {
	unregisterMobileNotificationMirror()
	vi.useRealTimers()
	vi.restoreAllMocks()
	hooks.enqueue.mockReset()
})
describe("chat notification retry", () => {
	it("does not fail a completed chat and retries in the original user context", async () => {
		vi.useFakeTimers()
		vi.spyOn(console, "warn").mockImplementation(() => undefined)
		fixtureSession(chatStore("user-1"), "completed")
		const owners: string[] = []
		hooks.enqueue.mockImplementation(() => {
			owners.push(currentUserId())
			if (owners.length === 1) throw new Error("temporary queue failure")
			return 1
		})
		registerMobileNotificationMirror()
		expect(() =>
			runWithUserContext("user-1", () =>
				hooks.listener?.(
					{ id: "completed-run", sessionId: "completed", assistantContent: "Finished" } as ChatRun,
					"done",
				),
			),
		).not.toThrow()
		await runWithUserContext("user-2", () => vi.advanceTimersByTimeAsync(3001))
		expect(owners).toEqual(["user-1", "user-1"])
		expect(hooks.enqueue.mock.calls).toHaveLength(2)
	})
})
