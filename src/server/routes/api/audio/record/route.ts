import { stopAudioRecording } from "$lib/server/integrations/audio-input"
import { listenToSpeech } from "$lib/server/audio/listen"
import { readJsonBody } from "$lib/server/http"
import { error, json, type RequestEvent } from "$lib/server/http-kit"

export async function POST({ request }: RequestEvent) {
	const body = (await readJsonBody(request)) as { device?: unknown }
	if (typeof body.device !== "string" || body.device.length > 512) error(400, "A microphone is required")
	const recording = await listenToSpeech(5, body.device, {}, request.signal)
	try {
		if (!recording.transcript) throw new Error(recording.error ?? "Transcription failed")
		const transcript = recording.transcript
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
