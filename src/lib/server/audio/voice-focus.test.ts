import { afterEach, beforeEach, expect, it, vi } from "vitest"
const mocks = vi.hoisted(() => ({ user: "user-1", get: vi.fn(), update: vi.fn(), voice: vi.fn() }))
vi.mock("../core/users", () => ({
	currentUserId: () => mocks.user,
	runWithUserContext: (_user: string, call: () => unknown) => call(),
}))
vi.mock("../chat/sessions", () => ({ getChatSession: mocks.get, updateChatSession: mocks.update }))
vi.mock("../chat/voice-settings", () => ({ chatVoiceSettings: mocks.voice }))
import { setVoiceFocus, focusedVoiceChat, focusedVoiceTarget, VOICE_FOCUS_TTL_MS } from "./voice-focus"
beforeEach(() => {
	mocks.update.mockClear()
	vi.useFakeTimers()
	mocks.user = "user-1"
	mocks.get.mockReturnValue({ id: "chat" })
	mocks.voice.mockReturnValue({ listening_mode: "always-on" })
})
afterEach(() => {
	const current = focusedVoiceChat()
	if (current) {
		mocks.user = current.userId
		setVoiceFocus(current.clientId, null)
	}
	vi.useRealTimers()
})
it("routes to the foreground chat and never lets another client's heartbeat or close steal it", () => {
	setVoiceFocus("first", "chat-a", true)
	expect(focusedVoiceTarget()).toMatchObject({ sessionId: "chat-a", mode: "always-on" })
	setVoiceFocus("second", "chat-b", true)
	expect(setVoiceFocus("first", "chat-a")).toBe(false)
	expect(setVoiceFocus("first", null)).toBe(false)
	expect(focusedVoiceTarget()).toMatchObject({ sessionId: "chat-b" })
	setVoiceFocus("second", null)
	expect(focusedVoiceTarget()).toBeNull()
})
it("stops after a lost foreground heartbeat and resumes only when a client renews its presence", () => {
	setVoiceFocus("timeout", "chat", true)
	vi.advanceTimersByTime(VOICE_FOCUS_TTL_MS + 1)
	expect(focusedVoiceChat()).toBeNull()
	expect(focusedVoiceTarget()).toBeNull()
	setVoiceFocus("timeout", "chat")
	expect(focusedVoiceTarget()).not.toBeNull()
})
it("does not capture in a disabled, locked, archived, missing or other user's inaccessible chat", () => {
	setVoiceFocus("invalid", "chat", true)
	mocks.voice.mockReturnValue({ listening_mode: "disabled" })
	expect(focusedVoiceTarget()).toBeNull()
	mocks.get.mockReturnValue(null)
	expect(focusedVoiceTarget()).toBeNull()
	mocks.user = "other"
	expect(setVoiceFocus("invalid", null)).toBe(false)
})
it("rejects out-of-order focus and close requests from the same client", () => {
	expect(setVoiceFocus("ordered", "chat-a", true, 1)).toBe(true)
	expect(setVoiceFocus("ordered", "chat-b", true, 3)).toBe(true)
	expect(setVoiceFocus("ordered", null, false, 2)).toBe(false)
	expect(focusedVoiceChat()?.sessionId).toBe("chat-b")
	expect(setVoiceFocus("ordered", null, false, 4)).toBe(true)
	expect(setVoiceFocus("ordered", "chat-a", false, 3)).toBe(false)
	expect(focusedVoiceChat()).toBeNull()
})

it("preserves a manual pause across heartbeats and rejects stale or other-client resume requests", () => {
	setVoiceFocus("paused-client", "chat", true, 1)
	setVoiceFocus("paused-client", "chat", false, 2, true)
	expect(focusedVoiceTarget()).toMatchObject({ mode: "always-on", paused: true })
	setVoiceFocus("paused-client", "chat", false, 3)
	expect(focusedVoiceTarget()?.paused).toBe(true)
	expect(setVoiceFocus("paused-client", "chat", false, 2, false)).toBe(false)
	mocks.user = "another-user"
	expect(setVoiceFocus("paused-client", "chat", false, 4, false)).toBe(false)
	expect(focusedVoiceTarget()?.paused).toBe(true)
	mocks.user = "user-1"
	setVoiceFocus("paused-client", "chat", false, 4, false)
	expect(focusedVoiceTarget()).toMatchObject({ mode: "always-on", paused: false })
	mocks.voice.mockReturnValue({ listening_mode: "wake" })
	setVoiceFocus("paused-client", "chat", false, 5, true)
	expect(focusedVoiceTarget()).toMatchObject({ mode: "wake", paused: true })
	setVoiceFocus("paused-client", "different", true, 6)
	expect(focusedVoiceTarget()).toMatchObject({ sessionId: "different", paused: false })
})

it("does not let opening a chat with listening disabled steal the selected listening chat", () => {
	setVoiceFocus("listening-client", "selected", true, 1)
	mocks.voice.mockReturnValue({ listening_mode: "disabled" })
	expect(setVoiceFocus("browsing-client", "disabled-chat", true, 1)).toBe(false)
	expect(focusedVoiceChat()?.sessionId).toBe("selected")
	mocks.get.mockReturnValue(null)
	expect(setVoiceFocus("browsing-client", "missing-chat", true, 2)).toBe(false)
	expect(focusedVoiceChat()?.sessionId).toBe("selected")
})

it("selects the claimed chat exclusively but does not change preferences during heartbeat renewal", () => {
	setVoiceFocus("exclusive-client", "selected", true, 1)
	expect(mocks.update).toHaveBeenCalledExactlyOnceWith("selected", { listening_mode: "always-on" })
	setVoiceFocus("exclusive-client", "selected", false, 2)
	expect(mocks.update).toHaveBeenCalledTimes(1)
	mocks.voice.mockReturnValue({ listening_mode: "disabled" })
	expect(setVoiceFocus("exclusive-client", "disabled", true, 3)).toBe(false)
	expect(mocks.update).toHaveBeenCalledTimes(1)
})
