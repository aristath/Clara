import { playAudioAsset, stopAudioPlayback, testAudioOutput } from "$lib/server/integrations/audio-output"
import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { readJsonBody } from "$lib/server/http"
import { playSpeech, readChatSpeech } from "$lib/server/integrations/speech-replay"

export async function POST({ request }: RequestEvent) {
	const body = (await readJsonBody(request)) as {
		assetId?: unknown
		sessionId?: unknown
		devices?: unknown
		test?: unknown
	}
	if (body.test === true) {
		if (
			!Array.isArray(body.devices) ||
			body.devices.some(
				(device) => typeof device !== "string" || device.length > 512 || !/^[a-zA-Z0-9_.:-]+$/.test(device),
			)
		)
			error(400, "An audio output is required")
		await testAudioOutput(body.devices as string[])
	} else {
		if (typeof body.assetId !== "string" || body.assetId.length > 100) error(400, "An audio asset ID is required")
		if (body.sessionId !== undefined) await playSpeech(readChatSpeech(body.sessionId, body.assetId), request.signal)
		else await playAudioAsset(body.assetId, request.signal)
	}
	return json({ ok: true })
}

export function DELETE() {
	stopAudioPlayback()
	return json({ ok: true })
}
