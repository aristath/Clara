import { spawn } from "node:child_process"
import { join } from "node:path"
import { appRoot } from "../core/app-root"
import { audioInput } from "./engine"

/** A private pipe for bytes that must reach a browser or remote display. Local
 * host playback uses the persistent owner directly, without passing PCM here. */
export function openSpeechPipe(input: unknown, media: boolean, signal?: AbortSignal) {
	signal?.throwIfAborted()
	const child = spawn(join(appRoot(), ".bin/audio-runtime"), [media ? "--speech-media" : "--speech"], {
		stdio: "pipe",
	})
	let details = ""
	let force: ReturnType<typeof setTimeout> | undefined
	const stop = () => {
		if (child.exitCode !== null || child.signalCode !== null) return
		child.kill("SIGTERM")
		force ??= setTimeout(() => child.kill("SIGKILL"), 2000)
	}
	const finished = new Promise<void>((resolve, reject) => {
		child.once("error", reject)
		child.once("close", (code) => {
			clearTimeout(force)
			signal?.removeEventListener("abort", stop)
			if (signal?.aborted) reject(signal.reason instanceof Error ? signal.reason : new Error("Speech cancelled"))
			else if (code !== 0) reject(new Error(details.trim() || "Native speech stream disconnected"))
			else resolve()
		})
	})
	void finished.catch(() => undefined)
	child.stderr.on("data", (chunk: Buffer) => {
		details = (details + chunk.toString()).slice(-1024 * 1024)
	})
	// A failed native process reports its terminal cause through error/close.
	child.stdin.on("error", () => undefined)
	signal?.addEventListener("abort", stop, { once: true })
	if (signal?.aborted) stop()
	child.stdin.end(JSON.stringify(audioInput("speech", { input })))
	return {
		output: child.stdout,
		finished,
		async cancel() {
			stop()
			await finished.catch(() => undefined)
		},
	}
}

export async function* nativeSpeech(
	input: unknown,
	signal?: AbortSignal,
): AsyncGenerator<Buffer, Record<string, unknown>> {
	const pipe = openSpeechPipe(input, false, signal)
	pipe.output.setEncoding("utf8")
	let pending = ""
	let metadata: Record<string, unknown> | undefined
	try {
		for await (const chunk of pipe.output) {
			pending += chunk as string
			let boundary: number
			while ((boundary = pending.indexOf("\n")) !== -1) {
				const event = JSON.parse(pending.slice(0, boundary)) as {
					type: string
					pcm: string
					metadata: Record<string, unknown>
				}
				pending = pending.slice(boundary + 1)
				if (event.type === "audio") yield Buffer.from(event.pcm, "base64")
				else metadata = event.metadata
			}
		}
		await pipe.finished
		if (!metadata) throw new Error("Native speech stream ended without its receipt")
		return metadata
	} finally {
		await pipe.cancel()
	}
}
