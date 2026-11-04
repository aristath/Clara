import { audioCall, audioRequest } from "../audio/engine"
import { loadDeviceSettings } from "../core/settings"
import { onSpeechPlaybackChange } from "./audio-playback-events"

export interface BreathingPreset {
	filename: string
	description: string
	displayName?: string
	durationSeconds?: number
}
interface Selection {
	preset: BreathingPreset
	device: string
	volume: number
	isDefault: boolean
	selection: string[]
}

onSpeechPlaybackChange(async () => {
	await audioRequest("breathing-pause")
})
export function applyBreathingVolume(volume: number): void {
	audioCall("breathing-volume", { volume })
}
export function canConfigureBreathing(): boolean {
	return audioCall("breathing-can-configure")
}
export function breathingSelection(): Selection | null {
	return audioCall("breathing-selection")
}
export function breathingStatus(): Record<string, unknown> {
	return audioCall("breathing-status")
}
export function assertBreathingOutputAvailable(): void {
	audioCall("breathing-available")
}
export async function shutdownBreathingOutput(): Promise<void> {
	await audioRequest("breathing-shutdown")
}
export async function stopBreathing(fadeMs = 0): Promise<void> {
	await audioRequest("breathing-stop", { fadeMs })
}
export async function startBreathing(
	preset: BreathingPreset,
	path: string,
	volume: number,
	signal?: AbortSignal,
	isDefault = false,
	sequence = false,
	fadeInMs = 0,
): Promise<void> {
	const settings = loadDeviceSettings()
	await audioRequest(
		"breathing-start",
		{
			preset,
			path,
			volume,
			isDefault,
			sequence,
			fadeMs: fadeInMs,
			devices: settings.audioOutputDevices ?? [],
			baseVolume: settings.breathingVolume ?? 0.25,
		},
		signal,
	)
}
