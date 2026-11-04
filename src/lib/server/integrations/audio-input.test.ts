import { expect, it, vi } from "vitest"
import { audioCall, audioRequest } from "../audio/engine"
import { captureAudio } from "../audio/capture"
import { audioInputs, isAudioRecordingActive, recordAudioAsset, stopAudioRecording } from "./audio-input"
vi.mock("../audio/engine", () => ({ audioCall: vi.fn(), audioRequest: vi.fn() }))
vi.mock("../audio/capture", () => ({ captureAudio: vi.fn() }))
it("uses native device and recording ownership", async () => {
	vi.mocked(audioRequest).mockResolvedValue({ inputs: [{ id: "selected", available: true, muted: false }] })
	expect(await audioInputs()).toMatchObject({ inputs: [{ id: "selected" }] })
	vi.mocked(audioCall).mockReturnValue({ recording: true })
	expect(isAudioRecordingActive()).toBe(true)
	stopAudioRecording()
	expect(audioCall).toHaveBeenCalledWith("stop-recording")
})
it("retains the recording result interface", async () => {
	vi.mocked(captureAudio).mockResolvedValue({
		asset: { id: "saved" },
		device: "selected",
		microphone: "Mic",
		peak: 0.5,
		durationMs: 1000,
		transcript: null,
		error: null,
	} as Awaited<ReturnType<typeof captureAudio>>)
	const signal = new AbortController().signal
	expect(await recordAudioAsset(1, "selected", signal)).toEqual({
		asset: { id: "saved" },
		device: "selected",
		microphone: "Mic",
		peak: 0.5,
		durationMs: 1000,
	})
	expect(captureAudio).toHaveBeenCalledWith(1, "selected", signal)
})
