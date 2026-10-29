import type { VoiceTranscription } from "@clara/shared"
import { audioConfig } from "./config"
import { openRecognitionStream } from "../integrations/asr-stream"
import { stripWakePhrase } from "./voice-command"
export function transcriptWords(text: string): string {
	return (
		text
			.normalize("NFKC")
			.toLowerCase()
			.replaceAll("’", "'")
			.match(/[+-]?\p{N}+(?:[.,:/-]\p{N}+)*|[\p{L}\p{M}]+(?:['-][\p{L}\p{M}]+)*/gu) ?? []
	).join(" ")
}
export function combinedTranscript(records: VoiceTranscription[]): string {
	const spoken = records.filter((record) => !record.error && record.text.trim())
	if (!spoken.length) return ""
	if (new Set(spoken.map((record) => transcriptWords(record.text))).size === 1) return spoken[0].text.trim()
	return (
		"Alternative microphone transcriptions of the same spoken message:\n\n" +
		spoken.map((record) => `${record.label}: ${record.text.trim()}`).join("\n\n")
	)
}
export function openPairedRecognition(
	devices: { id: string; label: string; backendIndex: number }[],
	signal: AbortSignal,
	onPartial: (text: string) => void,
	wakePhrase?: string,
) {
	const config = audioConfig()
	const endpoints = config.streamingBaseURLs
	if (
		devices.length > endpoints.length ||
		devices.some((device) => device.backendIndex < 0 || device.backendIndex >= endpoints.length)
	)
		throw new Error(`Only ${endpoints.length} microphone transcription instances are configured`)
	const previews = new Map<string, string>(),
		failures = new Map<string, string>()
	const clean = (text: string) => (wakePhrase ? stripWakePhrase(text, wakePhrase) : text.trim())
	const streams = devices.map((device) => ({
		device,
		stream: openRecognitionStream(
			{},
			signal,
			(event) => {
				previews.set(device.id, clean(event.text))
				onPartial(
					devices.length === 1
						? (previews.get(device.id) ?? "")
						: devices.map((mic) => `${mic.label}: ${previews.get(mic.id) ?? "…"}`).join("\n"),
				)
			},
			endpoints[device.backendIndex],
		),
	}))
	return {
		write(frames: ReadonlyMap<string, Buffer>) {
			for (const { device, stream } of streams) {
				const frame = frames.get(device.id)
				if (frame && !failures.has(device.id)) stream.write(frame)
			}
		},
		drop(id: string, reason: string) {
			failures.set(id, reason)
			streams.find(({ device }) => device.id === id)?.stream.cancel()
		},
		cancel() {
			for (const { stream } of streams) stream.cancel()
		},
		async finish() {
			const transcriptions: VoiceTranscription[] = await Promise.all(
				streams.map(async ({ device, stream }) => {
					try {
						if (failures.has(device.id)) throw new Error(failures.get(device.id))
						const result = await stream.finish()
						return { deviceId: device.id, label: device.label, text: clean(result.text) }
					} catch (error) {
						return {
							deviceId: device.id,
							label: device.label,
							text: "",
							error: error instanceof Error ? error.message : "Transcription failed",
						}
					}
				}),
			)
			if (transcriptions.every((record) => record.error))
				throw new Error(
					transcriptions.length === 1
						? transcriptions[0].error
						: transcriptions.map((record) => `${record.label}: ${record.error}`).join("; "),
				)
			return { text: combinedTranscript(transcriptions), transcriptions }
		},
	}
}
