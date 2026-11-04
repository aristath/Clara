import { beforeEach, afterEach, expect, it, vi } from "vitest"
import type { VoiceListenerStatus, VoiceTranscription } from "@clara/shared"

const mocks = vi.hoisted(() => ({
	selected: null as null | {
		userId: string
		sessionId: string
		clientId: string
		mode: "wake" | "always-on"
		paused: boolean
	},
	user: "user-1",
	state: {} as VoiceListenerStatus,
	deliveries: [] as {
		target: Record<string, unknown>
		utteranceId: string
		text: string
		transcriptions?: VoiceTranscription[]
	}[],
	request: vi.fn<(op: string, args?: Record<string, unknown>) => Promise<unknown>>(),
	call: vi.fn(),
	require: vi.fn(),
	submit: vi.fn(),
	profiles: vi.fn(),
}))
vi.mock("./engine", () => ({ audioCall: mocks.call, audioRequest: mocks.request }))
vi.mock("./voice-focus", () => ({
	focusedVoiceTarget: () => mocks.selected,
	focusedVoiceChat: () => (mocks.selected ? { ...mocks.selected, expiresAt: Date.now() + 15000 } : null),
}))
vi.mock("./session-changes", () => ({ subscribeSessionChanges: vi.fn() }))
vi.mock("./voice-command", () => ({ requireVoiceChat: mocks.require, submitVoiceCommand: mocks.submit }))
vi.mock("../core/settings", () => ({
	loadDeviceSettings: () => ({ audioInputDevices: ["selected"], wakeWord: { phrase: "Clara", threshold: 0.2 } }),
}))
vi.mock("../core/users", () => ({
	currentUserId: () => mocks.user,
	loadProfiles: mocks.profiles,
	runWithUserContext: (user: string, work: () => unknown) => {
		const old = mocks.user
		mocks.user = user
		try {
			return work()
		} finally {
			mocks.user = old
		}
	},
}))
let listener: typeof import("./voice-listener")
const disabled = (): VoiceListenerStatus => ({
	phase: "disabled",
	partial: "",
	error: "",
	owned: true,
	sessionId: null,
	clientId: null,
	mode: null,
	utteranceId: null,
	wakeDetected: false,
})
beforeEach(async () => {
	vi.useFakeTimers()
	vi.resetModules()
	vi.resetAllMocks()
	mocks.user = "user-1"
	mocks.selected = { userId: "user-1", sessionId: "chat", clientId: "client", mode: "wake", paused: false }
	mocks.state = disabled()
	mocks.deliveries = []
	mocks.profiles.mockResolvedValue([{ id: "user-1" }])
	mocks.call.mockImplementation(() => mocks.state)
	mocks.request.mockImplementation((op, args) => {
		if (op === "voice-configure") {
			const target = args?.target as typeof mocks.selected
			mocks.state = target
				? {
						...disabled(),
						phase: target.paused ? "paused" : "listening",
						sessionId: target.sessionId,
						clientId: target.clientId,
						mode: target.mode,
					}
				: disabled()
		}
		if (op === "voice-poll") {
			const deliveries = mocks.deliveries
			mocks.deliveries = []
			return Promise.resolve({ generation: "worker", deliveries })
		}
		return Promise.resolve(null)
	})
	listener = await import("./voice-listener")
})
afterEach(async () => {
	await listener.stopVoiceListener()
	vi.clearAllTimers()
	vi.useRealTimers()
})
it("passes authorized focus, file settings and lease expiry to the native owner", async () => {
	await listener.configureVoiceListener()
	expect(mocks.request).toHaveBeenCalledWith("voice-configure", {
		target: { ...mocks.selected, phrase: "Clara", threshold: 0.2, expiresAt: Date.now() + 15000 },
		devices: ["selected"],
	})
	expect(listener.voiceListenerStatus("chat", "client")).toMatchObject({ phase: "listening", owned: true })
	mocks.user = "other"
	expect(listener.voiceListenerStatus()).toMatchObject({ phase: "disabled", owned: false })
	mocks.user = "user-1"
	expect(listener.voiceListenerStatus("other", "client").owned).toBe(false)
})
it("pauses the native listener and disables it when focus is released", async () => {
	mocks.selected!.paused = true
	await listener.configureVoiceListener()
	expect(listener.voiceListenerStatus().phase).toBe("paused")
	mocks.selected = null
	await listener.configureVoiceListener()
	expect(mocks.request).toHaveBeenLastCalledWith("voice-configure", { target: null })
})
it("does not retain capture for a locked, missing or unknown-profile target", async () => {
	mocks.require.mockImplementation(() => {
		throw new Error("Chat locked")
	})
	await listener.configureVoiceListener()
	expect(mocks.request).toHaveBeenCalledWith("voice-configure", { target: null })
	expect(listener.voiceListenerStatus().owned).toBe(false)
	mocks.require.mockReset()
	mocks.profiles.mockResolvedValue([])
	await expect(listener.configureVoiceListener()).rejects.toThrow("Open a chat")
	expect(mocks.request).toHaveBeenLastCalledWith("voice-configure", { target: null })
})
it("submits native final text once in its owner's context and retains microphone alternatives", async () => {
	await listener.configureVoiceListener()
	const records: VoiceTranscription[] = [
		{ deviceId: "a", label: "First", text: "Hello" },
		{ deviceId: "b", label: "Second", text: "", error: "Disconnected" },
	]
	mocks.deliveries = [
		{ target: { ...mocks.selected }, utteranceId: "utterance", text: "Hello", transcriptions: records },
	]
	await vi.advanceTimersByTimeAsync(100)
	expect(mocks.submit).toHaveBeenCalledExactlyOnceWith("chat", "Hello", records)
	await vi.advanceTimersByTimeAsync(100)
	expect(mocks.submit).toHaveBeenCalledOnce()
})
it("rechecks focus after a native reply and discards delivery to a stale chat", async () => {
	await listener.configureVoiceListener()
	let finish!: (value: unknown) => void
	const normal = mocks.request.getMockImplementation()!
	mocks.request.mockImplementation((op, args) =>
		op === "voice-poll"
			? new Promise((resolve) => {
					finish = resolve
				})
			: normal(op, args),
	)
	const target = { ...mocks.selected }
	await vi.advanceTimersByTimeAsync(50)
	mocks.selected = { ...mocks.selected!, sessionId: "other-chat" }
	finish({ generation: "worker", deliveries: [{ target, utteranceId: "old", text: "Hello" }] })
	await vi.advanceTimersByTimeAsync(1)
	expect(mocks.submit).not.toHaveBeenCalled()
})
it("reports application delivery failures without repeating accepted commands", async () => {
	await listener.configureVoiceListener()
	mocks.submit.mockImplementation(() => {
		throw new Error("Chat publication needs repair")
	})
	mocks.deliveries = [{ target: { ...mocks.selected }, utteranceId: "utterance", text: "Hello" }]
	await vi.advanceTimersByTimeAsync(100)
	expect(mocks.request).toHaveBeenCalledWith("voice-error", {
		userId: "user-1",
		utteranceId: "utterance",
		partial: "Hello",
		error: "Chat publication needs repair",
	})
	expect(mocks.submit).toHaveBeenCalledOnce()
})
