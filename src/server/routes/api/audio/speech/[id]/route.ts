import { speechInput } from "@clara/shared/speech"
import type { RequestHandler } from "$lib/server/http-kit"
import { readChatSpeech, readSpeech } from "$lib/server/integrations/speech-replay"
import { speechAudio } from "$lib/server/integrations/tts"
import { readJsonObjectBody } from "$lib/server/http"

/** POST is deliberate playback, never a preload or a GET/link preview. No audio is stored. */
export const POST: RequestHandler = async ({ params, request }) => {
	const body = await readJsonObjectBody(request)
	const recipe =
		body.sessionId === undefined ? await readSpeech(params.id) : readChatSpeech(body.sessionId, params.id)
	const controller = new AbortController()
	const signal = AbortSignal.any([controller.signal, request.signal])
	const source = speechAudio(speechInput(recipe), signal)
	const encoder = new TextEncoder()
	return new Response(
		new ReadableStream({
			async pull(stream) {
				try {
					const item = await source.next()
					stream.enqueue(
						encoder.encode(
							JSON.stringify(
								item.done
									? { type: "done", metadata: item.value }
									: { type: "audio", pcm: item.value.toString("base64") },
							) + "\n",
						),
					)
					if (item.done) stream.close()
				} catch (error) {
					stream.enqueue(
						encoder.encode(
							JSON.stringify({
								type: "error",
								error: error instanceof Error ? error.message : String(error),
							}) + "\n",
						),
					)
					stream.close()
				}
			},
			async cancel() {
				controller.abort()
				await source.return({})
			},
		}),
		{ headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } },
	)
}
