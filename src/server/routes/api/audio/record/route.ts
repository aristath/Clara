import { recordAudioAsset, stopAudioRecording } from "$lib/server/integrations/audio-input"
import { transcriptionConfig, transcribeOwnedAudioAsset } from "$lib/server/audio/transcription"
import { readJsonBody } from "$lib/server/http"
import { error, json, type RequestEvent } from "$lib/server/http-kit"

export async function POST({ request }: RequestEvent) {
	const body = (await readJsonBody(request)) as { device?: unknown }
	if (typeof body.device !== "string" || body.device.length > 512) error(400, "A microphone is required")
	const recording = await recordAudioAsset(5, body.device, request.signal)
	try {
		const transcript = await transcribeOwnedAudioAsset(recording.asset.id, {
			config: { ...transcriptionConfig(), backend: "qwen", modelName: "Qwen3-ASR-1.7B" },
			signal: request.signal,
		})
		return json({ ok: true, assetId: recording.asset.id, peak: recording.peak, ...transcript })
	} catch (err) {
		return json({
			ok: false,
			assetId: recording.asset.id,
			peak: recording.peak,
			error: err instanceof Error ? err.message : String(err),
		})
	}
}

export function DELETE() {
	stopAudioRecording()
	return json({ ok: true })
}
