import { playSoundSequence, stopSoundPlayback } from "$lib/server/integrations/sound-renderer"
import { loadSoundCatalog, previewSoundCatalog } from "$lib/server/integrations/sound-library"
import { soundLoopDuration } from "$lib/server/integrations/sound-duration"
import { currentBreathingStatus } from "$lib/server/integrations/breathing"
import { resolveSoundSequence } from "@clara/shared"
import { readJsonObjectBody } from "$lib/server/http"
import { error, json, type RequestEvent } from "$lib/server/http-kit"

function playbackId(value: unknown): string | undefined {
	if (value === undefined) return undefined
	if (typeof value !== "string" || !/^[a-z0-9][a-z0-9-]{0,95}$/i.test(value)) error(400, "Invalid sound playback ID")
	return value
}

export async function POST({ request, params }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	if (typeof body.sequence !== "string") error(400, "A sound sequence is required")
	if (body.duration !== undefined && typeof body.duration !== "string") error(400, "Duration must be text")
	const duration = body.duration
	const id = playbackId(params.playbackId ?? body.playbackId)
	if (params.playbackId && body.playbackId !== undefined && body.playbackId !== id)
		error(400, "Sound playback ID does not match")
	const catalog =
		body.catalog === undefined ? await loadSoundCatalog() : await previewSoundCatalog(body.catalog, body.sequence)
	try {
		soundLoopDuration(duration)
		resolveSoundSequence(body.sequence, catalog, { includeDisabled: true })
	} catch (err) {
		error(400, (err as Error).message)
	}
	const result = await playSoundSequence(body.sequence, request.signal, {
		catalog,
		includeDisabled: true,
		duration,
		playbackId: id,
	})
	return json({ ok: true, ...result, ...(result.looping ? { playbackId: currentBreathingStatus().playbackId } : {}) })
}

export async function DELETE({ params }: RequestEvent) {
	await stopSoundPlayback(playbackId(params.playbackId))
	return json({ ok: true })
}
