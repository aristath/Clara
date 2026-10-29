import type { VoiceTranscription } from "@clara/shared"
import type { openRecognitionStream } from "../integrations/asr-stream"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { configureVoiceListener, stopVoiceListener, voiceListenerStatus } from "./voice-listener"
import { subscribeInputMeter } from "../integrations/input-meter"

const mocks = vi.hoisted(() => ({
	settings: vi.fn<
		() => {
			audioInputDevices: string[]
			wakeWord: {
				enabled: boolean
				phrase: string
				sessionId: string
				threshold: number
				userId: string
				mode?: "wake" | "always-on"
			}
		}
	>(),
	saveSettings: vi.fn(),
	user: "user-1",
	clientId: "voice-client",
	spawn: vi.fn(),
	playback: false,
	paused: false,
	recording: false,
	inputs: vi.fn(),
	require: vi.fn(),
	submit: vi.fn<(sessionId: string, text: string, transcriptions?: VoiceTranscription[]) => void>(),
	save: vi.fn(),
	stream: vi.fn(),
}))
vi.mock("./voice-focus", () => ({
	focusedVoiceTarget: () => {
		const wake = mocks.settings().wakeWord
		return wake.enabled
			? {
					userId: wake.userId,
					sessionId: wake.sessionId,
					mode: wake.mode ?? "wake",
					clientId: mocks.clientId,
					paused: mocks.paused,
				}
			: null
	},
}))
vi.mock("node:child_process", () => ({ spawn: mocks.spawn }))
vi.mock("../core/settings", () => ({ loadDeviceSettings: mocks.settings, saveDeviceSettings: mocks.saveSettings }))
vi.mock("../core/users", () => ({
	currentUserId: () => mocks.user,
	loadProfiles: () => Promise.resolve([{ id: "user-1" }]),
	runWithUserContext: (_user: string, call: () => unknown) => call(),
}))
vi.mock("../integrations/audio-input", () => ({
	audioInputs: mocks.inputs,
	isAudioRecordingActive: () => mocks.recording,
	wav: (pcm: Buffer) => Buffer.concat([Buffer.alloc(44), pcm]),
}))
vi.mock("../integrations/audio-output", () => ({ isAudioPlaybackActive: () => mocks.playback }))
vi.mock("../integrations/asr-stream", () => ({ openRecognitionStream: mocks.stream }))
vi.mock("../chat/assets", () => ({ saveAssetBuffer: mocks.save }))
vi.mock("./voice-command", () => ({
	requireVoiceChat: mocks.require,
	stripWakePhrase: (text: string) => text.replace(/^Clara[. ]*/, ""),
	submitVoiceCommand: mocks.submit,
}))

function child() {
	const process = Object.assign(new EventEmitter(), {
		stdin: new PassThrough(),
		stdout: new PassThrough(),
		exitCode: null,
		signalCode: null as string | null,
		kill: vi.fn(),
	})
	// The detector process consumes PCM continuously, including during long utterances.
	process.stdin.resume()
	process.kill.mockImplementation(() => {
		process.signalCode = "SIGTERM"
		queueMicrotask(() => process.emit("close"))
		return true
	})
	return process
}
let detector: ReturnType<typeof child>, capture: ReturnType<typeof child>
const tick = () => new Promise<void>((done) => setImmediate(done))
function frame(index: number, wake = false, speech = false) {
	capture.stdout.write(Buffer.alloc(2560, 1))
	detector.stdout.write(JSON.stringify({ type: "frame", index, wake, speech }) + "\n")
}
beforeEach(() => {
	vi.resetAllMocks()
	mocks.user = "user-1"
	mocks.clientId = "voice-client"
	mocks.playback = false
	mocks.paused = false
	mocks.recording = false
	mocks.settings.mockReturnValue({
		audioInputDevices: ["jabra"],
		wakeWord: { enabled: true, phrase: "Clara", sessionId: "selected", threshold: 0.1, userId: "user-1" },
	})
	mocks.inputs.mockResolvedValue({ inputs: [{ id: "jabra", available: true, muted: false }] })
	detector = child()
	capture = child()
	mocks.spawn.mockReturnValueOnce(detector).mockReturnValueOnce(capture)
	mocks.save.mockResolvedValue({ id: "command-audio" })
	mocks.stream.mockReturnValue({
		write: vi.fn(),
		cancel: vi.fn(),
		finish: vi.fn(() => Promise.resolve({ text: "Clara. Hello", language: "English" })),
	})
})
afterEach(async () => {
	await stopVoiceListener()
})
async function ready() {
	await configureVoiceListener()
	detector.stdout.write('{"type":"ready","provider":"cpu","phrase":"Clara"}\n')
	await tick()
}
it("meters the existing microphone capture and clears the input level on a listening pause", async () => {
	const levels = vi.fn()
	const off = subscribeInputMeter("user-1", levels)
	try {
		await ready()
		const bytes = Buffer.alloc(2560)
		for (let offset = 0; offset < bytes.length; offset += 2) bytes.writeInt16LE(-16384, offset)
		capture.stdout.write(bytes)
		await vi.waitFor(() => expect(levels).toHaveBeenCalledWith({ peak: 0.5, available: true }))
		mocks.paused = true
		await configureVoiceListener()
		expect(levels).toHaveBeenLastCalledWith({ peak: 0, available: false })
		expect(mocks.spawn).toHaveBeenCalledTimes(2)
	} finally {
		off()
	}
})
it("keeps ambient microphone audio in memory and sends/saves nothing before a wake", async () => {
	await ready()
	for (let index = 0; index < 40; index++) frame(index)
	expect(voiceListenerStatus().phase).toBe("listening")
	expect(mocks.stream).not.toHaveBeenCalled()
	expect(mocks.save).not.toHaveBeenCalled()
	expect(mocks.spawn.mock.calls[1][1]).toEqual(
		expect.arrayContaining(["--capture", "--device=jabra", "--property=node.dont-fallback=true"]),
	)
})
it("streams a wake command, ends on silence, saves no audio and dispatches only text to the selected chat", async () => {
	await ready()
	frame(0, true, true)
	expect(mocks.submit).not.toHaveBeenCalled()
	for (let index = 1; index < 64; index++) frame(index)
	await tick()
	expect(
		(mocks.stream.mock.results[0].value as ReturnType<typeof openRecognitionStream>).write,
	).toHaveBeenCalledTimes(64)
	expect(mocks.save).not.toHaveBeenCalled()
	expect(mocks.submit).toHaveBeenCalledWith("selected", "Hello")
	mocks.user = "another-user"
	expect(voiceListenerStatus()).toMatchObject({
		phase: "disabled",
		partial: "",
		error: "",
		owned: false,
		sessionId: null,
	})
})
it.each(["wake", "always-on"] as const)(
	"combines speech across pauses shorter than five seconds in %s mode",
	async (mode) => {
		mocks.settings().wakeWord.mode = mode
		const combined = "First sentence. Second sentence."
		const finish = vi.fn(() => Promise.resolve({ text: mode === "wake" ? `Clara. ${combined}` : combined }))
		mocks.stream.mockReturnValue({ write: vi.fn(), cancel: vi.fn(), finish })
		await ready()
		frame(0, mode === "wake", true)
		for (let index = 1; index < 63; index++) frame(index)
		await tick()
		expect(finish).not.toHaveBeenCalled()
		expect(mocks.submit).not.toHaveBeenCalled()
		frame(63, false, true)
		for (let index = 64; index < 126; index++) frame(index)
		await tick()
		expect(voiceListenerStatus().phase).toBe("recording")
		expect(finish).not.toHaveBeenCalled()
		expect(mocks.stream).toHaveBeenCalledOnce()
		frame(126)
		await tick()
		expect(finish).toHaveBeenCalledOnce()
		expect(mocks.submit).toHaveBeenCalledExactlyOnceWith("selected", combined)
	},
)

it("still finalizes continuous speech at the 120-second limit", async () => {
	mocks.settings().wakeWord.mode = "always-on"
	const finish = vi.fn(() => Promise.resolve({ text: "Long utterance" }))
	mocks.stream.mockReturnValue({ write: vi.fn(), cancel: vi.fn(), finish })
	await ready()
	frame(0, false, true)
	const stream = mocks.stream.mock.results[0].value as ReturnType<typeof openRecognitionStream>
	for (let index = 1; index < 1499; index++) {
		frame(index, false, true)
		if (index % 32 === 0) await tick()
	}
	expect(finish).not.toHaveBeenCalled()
	frame(1499, false, true)
	await tick()
	expect(finish).toHaveBeenCalledOnce()
	expect(stream.write).toHaveBeenCalledTimes(1500)
	expect(mocks.submit).toHaveBeenCalledOnce()
})

it("suppresses wake events while Clara plays audio or an explicit recording owns capture", async () => {
	await ready()
	mocks.playback = true
	frame(0, true, true)
	mocks.playback = false
	mocks.recording = true
	frame(1, true, true)
	expect(voiceListenerStatus().phase).toBe("paused")
	expect(mocks.stream).not.toHaveBeenCalled()
})
it("refuses disconnected microphones without choosing a different source", async () => {
	mocks.inputs.mockResolvedValue({ inputs: [{ id: "other", available: true }] })
	await configureVoiceListener()
	expect(voiceListenerStatus().phase).toBe("error")
	expect(voiceListenerStatus().error).toMatch(/microphone/)
	expect(mocks.spawn).not.toHaveBeenCalled()
})
it("stops both microphone and CPU child processes and cancels the active stream", async () => {
	await ready()
	frame(0, true, true)
	const stream = mocks.stream.mock.results[0].value as ReturnType<typeof openRecognitionStream>
	await stopVoiceListener()
	expect(stream.cancel).toHaveBeenCalled()
	expect(detector.kill).toHaveBeenCalledWith("SIGTERM")
	expect(capture.kill).toHaveBeenCalledWith("SIGTERM")
	expect(mocks.submit).not.toHaveBeenCalled()
	expect(voiceListenerStatus().phase).toBe("disabled")
})

it("always-on starts on speech without a wake word and preserves a leading Clara in the transcript", async () => {
	const settings = mocks.settings()
	settings.wakeWord.mode = "always-on"
	await ready()
	for (let index = 0; index < 10; index++) frame(index)
	expect(mocks.stream).not.toHaveBeenCalled()
	frame(10, false, true)
	expect(voiceListenerStatus()).toMatchObject({ phase: "recording", mode: "always-on", wakeDetected: false })
	for (let index = 11; index < 74; index++) frame(index)
	await tick()
	expect(mocks.submit).toHaveBeenCalledWith("selected", "Clara. Hello")
	frame(74, false, true)
	for (let index = 75; index < 138; index++) frame(index)
	await tick()
	expect(mocks.submit).toHaveBeenCalledTimes(2)
	expect(mocks.stream).toHaveBeenCalledTimes(2)
})
it("does not submit empty transcripts in always-on mode", async () => {
	mocks.settings().wakeWord.mode = "always-on"
	mocks.stream.mockReturnValue({
		write: vi.fn(),
		cancel: vi.fn(),
		finish: vi.fn(() => Promise.resolve({ text: "  " })),
	})
	await ready()
	frame(0, false, true)
	for (let index = 1; index < 64; index++) frame(index)
	await tick()
	expect(mocks.submit).not.toHaveBeenCalled()
	expect(voiceListenerStatus().phase).toBe("listening")
})
it.each(["wake", "always-on"] as const)(
	"waits for the final transcript before submitting speech in %s mode",
	async (mode) => {
		mocks.settings().wakeWord.mode = mode
		let finalize!: (value: { text: string }) => void
		mocks.stream.mockReturnValue({
			write: vi.fn(),
			cancel: vi.fn(),
			finish: vi.fn(
				() =>
					new Promise((resolve) => {
						finalize = resolve
					}),
			),
		})
		await ready()
		frame(0, mode === "wake", true)
		const onPartial = mocks.stream.mock.calls[0][2] as (event: { text: string }) => void
		onPartial({ text: "Clara. Words still being recognized" })
		expect(mocks.submit).not.toHaveBeenCalled()
		for (let index = 1; index < 64; index++) frame(index)
		await tick()
		expect(voiceListenerStatus().phase).toBe("transcribing")
		expect(mocks.submit).not.toHaveBeenCalled()
		finalize({ text: "Clara. The complete message" })
		await tick()
		expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(
			"selected",
			mode === "wake" ? "The complete message" : "Clara. The complete message",
		)
	},
)

it("cancels always-on capture when audio playback starts", async () => {
	mocks.settings().wakeWord.mode = "always-on"
	await ready()
	frame(0, false, true)
	const stream = mocks.stream.mock.results[0].value as ReturnType<typeof openRecognitionStream>
	mocks.playback = true
	frame(1, false, true)
	expect(stream.cancel).toHaveBeenCalled()
	expect(mocks.submit).not.toHaveBeenCalled()
	expect(voiceListenerStatus().phase).toBe("paused")
})
it("stops capture when its chat becomes locked, archived or deleted even if configuration is unchanged", async () => {
	await ready()
	mocks.require.mockImplementation(() => {
		throw new Error("locked")
	})
	await configureVoiceListener()
	expect(detector.kill).toHaveBeenCalledWith("SIGTERM")
	expect(capture.kill).toHaveBeenCalledWith("SIGTERM")
	expect(voiceListenerStatus().phase).toBe("disabled")
})

it("buffers the start of the next always-on utterance while the previous transcript finalizes", async () => {
	mocks.settings().wakeWord.mode = "always-on"
	let finalize!: (value: { text: string }) => void
	const result = new Promise<{ text: string }>((resolve) => {
		finalize = resolve
	})
	mocks.stream.mockReturnValueOnce({ write: vi.fn(), cancel: vi.fn(), finish: vi.fn(() => result) })
	await ready()
	frame(0, false, true)
	for (let index = 1; index < 64; index++) frame(index)
	expect(voiceListenerStatus().phase).toBe("transcribing")
	frame(64, false, true)
	for (let index = 65; index < 79; index++) frame(index, false, true)
	expect(mocks.stream).toHaveBeenCalledTimes(1)
	finalize({ text: "First message" })
	await tick()
	expect(mocks.stream).toHaveBeenCalledTimes(2)
	for (let index = 79; index < 142; index++) frame(index)
	await tick()
	expect(mocks.submit.mock.calls.map((call) => call[1])).toEqual(["First message", "Clara. Hello"])
})

it("exposes wake detection immediately, replaces revisable live text, and clears it after text submission", async () => {
	await ready()
	expect(voiceListenerStatus("selected", "voice-client")).toMatchObject({
		phase: "listening",
		wakeDetected: false,
		partial: "",
	})
	frame(0, true, true)
	expect(voiceListenerStatus("selected", "voice-client")).toMatchObject({
		phase: "recording",
		wakeDetected: true,
		utteranceId: expect.any(String) as string,
	})
	const onPartial = mocks.stream.mock.calls[0][2] as (event: { text: string }) => void
	onPartial({ text: "Clara. Open the" })
	expect(voiceListenerStatus().partial).toBe("Open the")
	onPartial({ text: "Clara. Open my calendar" })
	expect(voiceListenerStatus().partial).toBe("Open my calendar")
	expect(mocks.submit).not.toHaveBeenCalled()
	for (let index = 1; index < 64; index++) frame(index)
	await tick()
	expect(voiceListenerStatus()).toMatchObject({ phase: "listening", wakeDetected: false, partial: "" })
	onPartial({ text: "late partial" })
	expect(voiceListenerStatus().partial).toBe("")
	expect(mocks.save).not.toHaveBeenCalled()
})

it("hides partials from another composer, a locked chat, and a changed client", async () => {
	await ready()
	frame(0, true, true)
	const onPartial = mocks.stream.mock.calls[0][2] as (event: { text: string }) => void
	onPartial({ text: "Clara. Private words" })
	for (const args of [
		["another", "voice-client"],
		["selected", "another-client"],
	]) {
		expect(voiceListenerStatus(...args)).toMatchObject({ owned: false, partial: "", wakeDetected: false })
	}
	mocks.require.mockImplementationOnce(() => {
		throw new Error("locked")
	})
	expect(voiceListenerStatus()).toMatchObject({ owned: false, partial: "" })
	mocks.clientId = "another-client"
	expect(voiceListenerStatus()).toMatchObject({ owned: false, partial: "" })
})

it("does not submit a late final transcript after another client claims the same chat", async () => {
	let finalize!: (value: { text: string }) => void
	mocks.stream.mockReturnValue({
		write: vi.fn(),
		cancel: vi.fn(),
		finish: vi.fn(
			() =>
				new Promise((resolve) => {
					finalize = resolve
				}),
		),
	})
	await ready()
	frame(0, true, true)
	for (let index = 1; index < 64; index++) frame(index)
	expect(voiceListenerStatus().phase).toBe("transcribing")
	mocks.clientId = "new-client"
	finalize({ text: "Clara. Late command" })
	await tick()
	expect(mocks.submit).not.toHaveBeenCalled()
	expect(voiceListenerStatus().owned).toBe(false)
})

it("reports transcription errors with the live preview, without attaching or saving audio", async () => {
	mocks.stream.mockReturnValue({
		write: vi.fn(),
		cancel: vi.fn(),
		finish: vi.fn(() => Promise.reject(new Error("ASR unavailable"))),
	})
	await ready()
	frame(0, true, true)
	const onPartial = mocks.stream.mock.calls[0][2] as (event: { text: string }) => void
	onPartial({ text: "Clara. Incomplete words" })
	for (let index = 1; index < 64; index++) frame(index)
	await tick()
	expect(voiceListenerStatus()).toMatchObject({
		phase: "error",
		partial: "Incomplete words",
		error: "ASR unavailable",
		wakeDetected: false,
	})
	expect(mocks.save).not.toHaveBeenCalled()
	expect(mocks.submit).not.toHaveBeenCalled()
})

it("manual pause cancels the utterance, stops capture, survives renewals and resumes the existing mode", async () => {
	mocks.settings().wakeWord.mode = "always-on"
	await ready()
	frame(0, false, true)
	const stream = mocks.stream.mock.results[0].value as ReturnType<typeof openRecognitionStream>
	mocks.paused = true
	await configureVoiceListener()
	expect(stream.cancel).toHaveBeenCalled()
	expect(capture.kill).toHaveBeenCalledWith("SIGTERM")
	expect(detector.kill).toHaveBeenCalledWith("SIGTERM")
	expect(voiceListenerStatus()).toMatchObject({ phase: "paused", owned: true, partial: "", mode: "always-on" })
	await configureVoiceListener()
	await configureVoiceListener()
	expect(mocks.spawn).toHaveBeenCalledTimes(2)
	expect(mocks.submit).not.toHaveBeenCalled()
	const resumedDetector = child(),
		resumedCapture = child()
	mocks.spawn.mockReturnValueOnce(resumedDetector).mockReturnValueOnce(resumedCapture)
	mocks.paused = false
	await configureVoiceListener()
	resumedDetector.stdout.write('{"type":"ready","provider":"cpu","phrase":"Clara"}\n')
	await tick()
	expect(voiceListenerStatus()).toMatchObject({ phase: "listening", mode: "always-on" })
	expect(mocks.spawn).toHaveBeenCalledTimes(4)
})
it("a pause immediately prevents a late final transcript from being posted", async () => {
	let finalize!: (value: { text: string }) => void
	mocks.stream.mockReturnValue({
		write: vi.fn(),
		cancel: vi.fn(),
		finish: vi.fn(
			() =>
				new Promise((resolve) => {
					finalize = resolve
				}),
		),
	})
	await ready()
	frame(0, true, true)
	for (let index = 1; index < 64; index++) frame(index)
	expect(voiceListenerStatus().phase).toBe("transcribing")
	mocks.paused = true
	finalize({ text: "Clara. Do not post this interrupted command" })
	await tick()
	expect(mocks.submit).not.toHaveBeenCalled()
	await configureVoiceListener()
	expect(voiceListenerStatus().phase).toBe("paused")
})

async function pairedReady() {
	const detectorB = child(),
		captureB = child()
	mocks.settings().audioInputDevices = ["jabra", "plantronics"]
	mocks.settings().wakeWord.mode = "always-on"
	mocks.inputs.mockResolvedValue({
		inputs: [
			{ id: "jabra", label: "Jabra", available: true, muted: false },
			{ id: "plantronics", label: "Plantronics", available: true, muted: false },
		],
	})
	mocks.spawn
		.mockReset()
		.mockReturnValueOnce(detector)
		.mockReturnValueOnce(detectorB)
		.mockReturnValueOnce(capture)
		.mockReturnValueOnce(captureB)
	await configureVoiceListener()
	detector.stdout.write('{"type":"ready","provider":"cpu","phrase":"Clara"}\n')
	await tick()
	expect(mocks.spawn).toHaveBeenCalledTimes(2)
	detectorB.stdout.write('{"type":"ready","provider":"cpu","phrase":"Clara"}\n')
	await tick()
	return { detectorB, captureB }
}
it("groups both microphones into one utterance and one message, retaining different transcripts", async () => {
	const { detectorB, captureB } = await pairedReady()
	mocks.stream
		.mockReturnValueOnce({
			write: vi.fn(),
			cancel: vi.fn(),
			finish: () => Promise.resolve({ text: "Meet Mary at four." }),
		})
		.mockReturnValueOnce({
			write: vi.fn(),
			cancel: vi.fn(),
			finish: () => Promise.resolve({ text: "Meet Marie at five." }),
		})
	function other(index: number, speech = false) {
		captureB.stdout.write(Buffer.alloc(2560, 2))
		detectorB.stdout.write(JSON.stringify({ type: "frame", index, wake: false, speech }) + "\n")
	}
	frame(0, false, true)
	expect(mocks.stream).not.toHaveBeenCalled()
	other(0, true)
	expect(mocks.stream).toHaveBeenCalledTimes(2)
	for (let index = 1; index < 64; index++) {
		frame(index)
		other(index)
	}
	await tick()
	expect(mocks.submit).toHaveBeenCalledExactlyOnceWith(
		"selected",
		expect.stringContaining("Jabra: Meet Mary at four."),
		expect.arrayContaining([expect.objectContaining({ deviceId: "plantronics", text: "Meet Marie at five." })]),
	)
})
it("keeps the other microphone working when one capture disconnects", async () => {
	const { captureB } = await pairedReady()
	captureB.emit("close")
	expect(voiceListenerStatus().phase).toBe("listening")
	expect(voiceListenerStatus().warning).toContain("Plantronics")
	frame(0, false, true)
	for (let index = 1; index < 64; index++) frame(index)
	await tick()
	expect(mocks.submit).toHaveBeenCalledWith("selected", "Clara. Hello")
	expect(capture.kill).not.toHaveBeenCalled()
})

it("keeps the surviving microphone on its own backend after the first capture disconnects", async () => {
	const { detectorB, captureB } = await pairedReady()
	detector.emit("close")
	for (let index = 0; index < 64; index++) {
		captureB.stdout.write(Buffer.alloc(2560, 2))
		detectorB.stdout.write(JSON.stringify({ type: "frame", index, wake: false, speech: index === 0 }) + "\n")
	}
	await tick()
	expect(mocks.submit).toHaveBeenCalledWith("selected", "Clara. Hello")
	expect(mocks.stream.mock.calls[0][3]).toBe("http://127.0.0.1:8895")
})
