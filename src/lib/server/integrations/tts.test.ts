import { createServer, type Server } from "node:http"
import { once } from "node:events"
import { readFileSync } from "node:fs"
import { beforeAll, afterAll, beforeEach, expect, it } from "vitest"
import runtime from "../core/runtime-config"
import { speechAudio, speechVoices, prepareSpeech, createSpeechClonePrompt } from "./tts"

const original = structuredClone(runtime)
const input = { input: "Hello", mode: "design", language: "English", instructions: "Warmly." } as const
const fixture = JSON.parse(
	readFileSync("packages/audio-transcription/host/testdata/streams-predecessor.json", "utf8"),
) as { speech: { name: string; lines: unknown[]; chunks: string[]; metadata: unknown; error: string | null }[] }
let server: Server
let wire = ""
let submissions = 0
let block = false
let disconnected: (() => void) | undefined
let submitted: (() => void) | undefined
beforeAll(async () => {
	server = createServer((q, response) => {
		void (async () => {
			for await (const _chunk of q) {
				/* Receive the actual production request. */
			}
			if (q.url === "/v1/voices") {
				response.setHeader("content-type", "application/json")
				response.end('{"device":"cpu","streaming":true}')
				return
			}
			if (q.url === "/v1/audio/speech/prepare") {
				response.setHeader("content-type", "application/json")
				response.end(JSON.stringify({ input }))
				return
			}
			if (q.url === "/v1/voice-clone-prompt") {
				response.setHeader("content-type", "application/json")
				response.end('{ "opaque": [1, 2] }\n')
				return
			}
			submissions++
			response.setHeader("content-type", "application/x-ndjson")
			response.on("close", () => disconnected?.())
			if (block) {
				response.flushHeaders()
				submitted?.()
				return
			}
			// Split JSON and UTF-8 across actual HTTP chunks.
			const bytes = Buffer.from(wire)
			for (let offset = 0; offset < bytes.length; offset += 7) response.write(bytes.subarray(offset, offset + 7))
			response.end()
		})().catch((error: unknown) => response.destroy(error instanceof Error ? error : new Error(String(error))))
	})
	server.listen(0, "127.0.0.1")
	await once(server, "listening")
	const address = server.address()
	if (!address || typeof address === "string") throw new Error("Missing endpoint")
	runtime.services.ttsBaseUrl = `http://127.0.0.1:${address.port}`
	runtime.media.ttsTimeoutMs = 10000
})
afterAll(async () => {
	Object.assign(runtime.services, original.services)
	Object.assign(runtime.media, original.media)
	server.closeAllConnections()
	await new Promise<void>((resolve) => server.close(() => resolve()))
})
beforeEach(() => {
	submissions = 0
	block = false
	submitted = undefined
	disconnected = undefined
})
for (const row of fixture.speech) {
	it(`preserves captured TypeScript speech behavior through the real native pipe: ${row.name}`, async () => {
		wire = row.lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n")
		const source = speechAudio(input)
		const chunks: string[] = []
		let metadata: unknown = null
		let failure: string | null = null
		try {
			for (;;) {
				const next = await source.next()
				if (next.done) {
					metadata = next.value
					break
				}
				chunks.push(next.value.toString("base64"))
			}
		} catch (error) {
			failure = error instanceof Error ? error.message : String(error)
		}
		expect(chunks).toEqual(row.chunks)
		expect(metadata).toEqual(row.metadata)
		expect(failure).toBe(row.error)
		expect(submissions).toBe(1)
	})
}
it("cancels the actual upstream inference while waiting for the first audio", async () => {
	block = true
	const started = new Promise<void>((resolve) => {
		submitted = resolve
	})
	const stopped = new Promise<void>((resolve) => {
		disconnected = resolve
	})
	const controller = new AbortController()
	const source = speechAudio(input, controller.signal)
	const next = source.next()
	const failed = expect(next).rejects.toThrow()
	await started
	controller.abort()
	await failed
	await stopped
	expect(submissions).toBe(1)
})
it("reads capabilities, prepares inputs and preserves opaque clone bytes through native controls", async () => {
	expect(await speechVoices()).toEqual({ device: "cpu", streaming: true })
	expect(await prepareSpeech(input)).toEqual(input)
	expect((await createSpeechClonePrompt({ reference_audio: "fixture" })).toString()).toBe('{ "opaque": [1, 2] }\n')
})
it("does not submit canceled or invalid-timeout inference", async () => {
	await expect(speechAudio(input, AbortSignal.abort()).next()).rejects.toThrow()
	runtime.media.ttsTimeoutMs = 0
	try {
		await expect(speechAudio(input).next()).rejects.toThrow("ttsTimeoutMs")
	} finally {
		runtime.media.ttsTimeoutMs = 10000
	}
	expect(submissions).toBe(0)
})
