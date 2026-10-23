import { playSoundSequence, stopSoundPlayback } from "$lib/server/integrations/sound-renderer"
import { loadSoundCatalog, previewSoundCatalog } from "$lib/server/integrations/sound-library"
import { soundLoopDuration } from "$lib/server/integrations/sound-duration"
import { resolveSoundSequence } from "@clara/shared"
import { readJsonObjectBody } from "$lib/server/http"
import { error, json, type RequestEvent } from "$lib/server/http-kit"

export async function POST({ request }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	if (typeof body.sequence !== "string") error(400, "A sound sequence is required")
	if (body.duration !== undefined && typeof body.duration !== "string") error(400, "Duration must be text")
	const duration = body.duration
	const catalog =
		body.catalog === undefined ? await loadSoundCatalog() : await previewSoundCatalog(body.catalog, body.sequence)
	try {
		soundLoopDuration(duration)
		resolveSoundSequence(body.sequence, catalog, { includeDisabled: true })
	} catch (err) {
		error(400, (err as Error).message)
	}
	return json({
		ok: true,
		...(await playSoundSequence(body.sequence, request.signal, {
			catalog,
			includeDisabled: true,
			duration: duration,
		})),
	})
}

export async function DELETE() {
	await stopSoundPlayback()
	return json({ ok: true })
}
