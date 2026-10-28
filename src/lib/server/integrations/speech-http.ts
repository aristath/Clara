import runtime from "../core/runtime-config.ts"
import { speechInput } from "@clara/shared/speech"
import { spawn } from "node:child_process"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { bufferedPcm } from "@clara/shared/speech"
import { readSpeech } from "./speech-replay"
import { speechAudio } from "./tts"

/** Native media consumers (e.g. comic narration) receive a streaming container.
 * Encoding is incremental and pipe-backed. Neither PCM nor Opus is saved. */
export async function speechMediaResponse(id: string, request: Request): Promise<Response> {
	const recipe = await readSpeech(id)
	const controller = new AbortController()
	const signal = AbortSignal.any([request.signal, controller.signal])
	const encoder = spawn(
		runtime.media.ffmpeg,
		[
			"-hide_banner",
			"-loglevel",
			"error",
			"-f",
			"s16le",
			"-ar",
			"24000",
			"-ac",
			"1",
			"-i",
			"pipe:0",
			"-c:a",
			"libopus",
			"-b:a",
			"64k",
			"-f",
			"ogg",
			"-flush_packets",
			"1",
			"-page_duration",
			"200000",
			"pipe:1",
		],
		{ signal, stdio: ["pipe", "pipe", "pipe"] },
	)
	let details = ""
	encoder.stderr.on("data", (chunk: Buffer) => {
		details = (details + chunk.toString()).slice(-1000)
	})
	const closed = new Promise<void>((resolve, reject) => {
		encoder.once("error", reject)
		encoder.once("close", (code) =>
			code === 0 ? resolve() : reject(new Error(`Speech encoding failed: ${details}`)),
		)
	})
	const input = pipeline(
		Readable.from(bufferedPcm(speechAudio(speechInput(recipe), signal), signal), {
			objectMode: false,
			highWaterMark: 16384,
		}),
		encoder.stdin,
		{
			signal,
		},
	)
	const finished = Promise.all([input, closed]).catch((error: unknown) => {
		controller.abort()
		throw error
	})
	// Attach immediately: disconnects can reject before the response's next pull.
	void finished.catch(() => undefined)
	const output = encoder.stdout[Symbol.asyncIterator]()
	return new Response(
		new ReadableStream({
			async pull(stream) {
				try {
					const next = await output.next()
					if (next.done) {
						await finished
						stream.close()
						controller.abort()
					} else stream.enqueue(new Uint8Array(next.value))
				} catch (error) {
					controller.abort()
					stream.error(error)
				}
			},
			async cancel() {
				controller.abort()
				await finished.catch(() => undefined)
			},
		}),
		{ headers: { "content-type": "audio/ogg", "cache-control": "no-store" } },
	)
}
