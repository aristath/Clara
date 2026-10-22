import { renderSoundSequence } from "$lib/server/integrations/sound-renderer"
import { previewSoundCatalog } from "$lib/server/integrations/sound-library"
import { readJsonObjectBody } from "$lib/server/http"
import { error, isHttpError, json, type RequestEvent } from "$lib/server/http-kit"

export async function POST({ request }: RequestEvent) {
	const body = await readJsonObjectBody(request)
	if (typeof body.sequence !== "string") error(400, "A sound sequence is required")
	try {
		const catalog = body.catalog === undefined ? undefined : await previewSoundCatalog(body.catalog, body.sequence)
		const rendered = await renderSoundSequence(body.sequence, {
			catalog,
			includeDisabled: true,
			signal: request.signal,
		})
		return json({
			audioBase64: rendered.audio.toString("base64"),
			durationSeconds: rendered.durationSeconds,
			steps: rendered.steps,
		})
	} catch (err) {
		if (isHttpError(err)) throw err
		error(400, (err as Error).message)
	}
}
