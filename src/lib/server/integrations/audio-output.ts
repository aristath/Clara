import { randomUUID } from "node:crypto"
import { stat } from "node:fs/promises"
import { SPEECH_RECIPE_MIME, type SpeechInput } from "@clara/shared/speech"
import { getAsset, getAssetPath } from "../chat/assets"
import { loadDeviceSettings } from "../core/settings"
import { audioCall, audioRequest } from "../audio/engine"
import { error } from "../http-kit"
import { notifySpeechPlayback } from "./audio-playback-events"

export interface AudioOutput {
	id: string
	label: string
	isDefault: boolean
	available: boolean
}
export function isAudioPlaybackActive(): boolean {
	return audioCall<{ playback: boolean }>("state").playback
}
export function audioOutputs(): Promise<{ outputs: AudioOutput[]; warning?: string }> {
	return audioRequest("outputs", { devices: loadDeviceSettings().audioOutputDevices ?? [] })
}

async function play(
	op: "play-file" | "play-speech" | "test-output",
	args: Record<string, unknown>,
	signal?: AbortSignal,
) {
	signal?.throwIfAborted()
	const captureId = randomUUID()
	// Reserve before application callbacks so their asynchronous work cannot
	// admit another foreground player or leave the microphone gate open.
	audioCall("reserve-playback", { captureId })
	let started = false
	const release = async () => {
		try {
			const result = await audioRequest<{ cleanupWarning?: string } | null>("release-playback", { captureId })
			if (result?.cleanupWarning) console.warn(result.cleanupWarning)
		} catch (error) {
			console.warn("Audio output cleanup needs repair:", error)
		}
	}
	try {
		await notifySpeechPlayback(true)
		signal?.throwIfAborted()
		started = true
		return await audioRequest<{ metadata: Record<string, unknown> }>(
			op,
			{
				devices: loadDeviceSettings().audioOutputDevices ?? [],
				volume: loadDeviceSettings().speechVolume ?? 1,
				...args,
				captureId,
			},
			signal,
		)
	} finally {
		if (!started) await release()
		try {
			await notifySpeechPlayback(false)
		} finally {
			if (started) await release()
		}
	}
}
export async function playAudioFile(path: string, signal?: AbortSignal): Promise<void> {
	await play("play-file", { path }, signal)
}
export async function playSpeechAudio(input: SpeechInput, signal?: AbortSignal): Promise<Record<string, unknown>> {
	const result = await play("play-speech", { input }, signal)
	return result.metadata
}
export async function applySpeechVolume(): Promise<void> {
	await audioRequest("speech-volume", { volume: loadDeviceSettings().speechVolume ?? 1 })
}
export async function playAudioAsset(assetId: string, signal?: AbortSignal): Promise<void> {
	const asset = getAsset(assetId)
	const path = getAssetPath(assetId)
	if (!asset || !path) error(404, "Audio attachment not found")
	if (asset.mimeType === SPEECH_RECIPE_MIME) {
		const { readSpeech, playSpeech } = await import("./speech-replay")
		await playSpeech(await readSpeech(assetId), signal)
		return
	}
	if (!asset.mimeType.startsWith("audio/")) error(415, "Attachment is not audio")
	if ((await stat(path)).size > 10 * 1024 * 1024) error(413, "Audio exceeds the 10 MiB playback limit")
	await playAudioFile(path, signal)
}
export async function shutdownAudioPlayback(): Promise<void> {
	await audioRequest("shutdown-playback")
}
export function stopAudioPlayback(): void {
	audioCall("stop-playback")
}
export async function testAudioOutput(devices: string[]): Promise<void> {
	await play("test-output", { devices })
}
