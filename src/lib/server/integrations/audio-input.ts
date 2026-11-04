import { audioCall, audioRequest } from "../audio/engine"
import { captureAudio } from "../audio/capture"

export interface AudioInputDevice {
	id: string
	label: string
	isDefault: boolean
	available: boolean
	muted: boolean
}
export function audioInputs(): Promise<{ inputs: AudioInputDevice[] }> {
	return audioRequest("inputs")
}
export function stopAudioRecording(): void {
	audioCall("stop-recording")
}
export function isAudioRecordingActive(): boolean {
	return audioCall<{ recording: boolean }>("state").recording
}
export async function recordAudioAsset(durationSeconds: number, device?: string, signal?: AbortSignal) {
	const { transcript: _transcript, error: _error, ...recording } = await captureAudio(durationSeconds, device, signal)
	return recording
}
