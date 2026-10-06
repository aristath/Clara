import { playAudioAsset, stopAudioPlayback, testAudioOutput } from "$lib/server/integrations/audio-output"
import { error, json, type RequestEvent } from "$lib/server/http-kit"
import { readJsonBody } from "$lib/server/http"

export async function POST({ request }: RequestEvent) {
	const body = (await readJsonBody(request)) as { assetId?: unknown; device?: unknown; test?: unknown }
	if (body.test === true) {
		if (typeof body.device !== "string" || body.device.length > 512) error(400, "An audio output is required")
		await testAudioOutput(body.device)
	} else {
		if (typeof body.assetId !== "string" || body.assetId.length > 100) error(400, "An audio asset ID is required")
		await playAudioAsset(body.assetId)
	}
	return json({ ok: true })
}

export function DELETE() {
	stopAudioPlayback()
	return json({ ok: true })
}
