import { randomUUID } from "node:crypto"
import { saveProducedAssetFile } from "../chat/assets"
import { loadDeviceSettings } from "../core/settings"
import { audioRequest } from "./engine"
import { GoTransportError } from "../core/go-engine"
import type { AudioTranscript } from "./types"
import type { RecognitionOptions } from "../integrations/asr"

interface Captured {
	id: string
	path: string
	device: string
	microphone: string
	durationMs: number
	peak: number
}

/** Native PCM stays native; Core publishes through the existing asset owner. */
export async function captureAudio(
	seconds: number,
	device = loadDeviceSettings().audioInputDevices?.[0] ?? "",
	signal?: AbortSignal,
	options?: RecognitionOptions,
) {
	const captureId = randomUUID()
	let captured: Captured | undefined
	let published = false
	try {
		try {
			captured = await audioRequest<Captured>(
				"capture",
				{
					captureId,
					seconds,
					device,
					recognize: options !== undefined,
					options,
				},
				signal,
			)
		} catch (error) {
			// A completed capture can outlive a scratch-file flush/rename failure.
			// Publish those bytes instead of discarding them or repeating capture.
			const retained =
				(error as { result?: Captured }).result ??
				(error instanceof GoTransportError
					? await audioRequest<Captured>("recover-capture", { captureId, seconds, device }).catch(
							() => undefined,
						)
					: undefined)
			if (!retained?.path) throw error
			captured = retained
			console.warn("Microphone capture completed; recovering its saved audio:", error)
		}
		const asset = await saveProducedAssetFile(captured.path, "clara-microphone.wav", "audio/wav", captureId)
		published = true
		await audioRequest("confirm-capture", { captureId }).catch((error: unknown) => {
			console.warn("Microphone audio saved; scratch cleanup needs repair:", error)
		})
		const recording = {
			asset,
			device: captured.device,
			microphone: captured.microphone,
			durationMs: captured.durationMs,
			peak: captured.peak,
		}
		if (options === undefined) return { ...recording, transcript: null, error: null }
		try {
			const transcript = await audioRequest<AudioTranscript>("finish-recognition", { captureId }, signal)
			return { ...recording, transcript, error: null }
		} catch (error) {
			return {
				...recording,
				transcript: null,
				error: error instanceof Error ? error.message : "Recognition failed",
			}
		}
	} catch (error) {
		if (captured && !published) {
			throw new Error(
				`Captured audio is retained at ${captured.path}; saving needs repair. Do not repeat recording to fix saving.`,
				{ cause: error },
			)
		}
		throw error
	} finally {
		await audioRequest(published ? "discard-capture" : "cancel-capture", { captureId }).catch((error: unknown) => {
			console.warn("Microphone cleanup needs repair:", error)
		})
	}
}
