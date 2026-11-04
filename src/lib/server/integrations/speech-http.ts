import { speechInput } from "@clara/shared/speech"
import { readSpeech } from "./speech-replay"
import { openSpeechPipe } from "../audio/speech-stream"

/** Core authorizes the recipe and forwards the native encoder's container. */
export async function speechMediaResponse(id: string, request: Request): Promise<Response> {
	const recipe = await readSpeech(id)
	const pipe = openSpeechPipe(speechInput(recipe), true, request.signal)
	const output = pipe.output[Symbol.asyncIterator]()
	return new Response(
		new ReadableStream({
			async pull(stream) {
				try {
					const next = await output.next()
					if (next.done) {
						await pipe.finished
						stream.close()
					} else stream.enqueue(new Uint8Array(next.value))
				} catch (error) {
					await pipe.cancel()
					stream.error(error)
				}
			},
			async cancel() {
				await pipe.cancel()
			},
		}),
		{ headers: { "content-type": "audio/ogg", "cache-control": "no-store" } },
	)
}
