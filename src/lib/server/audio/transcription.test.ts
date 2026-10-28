import { createServer, type Server } from "node:http"
import { readFileSync } from "node:fs"
import { mkdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { once } from "node:events"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { CLARA_DIR } from "../core/paths"
import { transcribeAudio, audioTranscriptionStatus } from "./transcription"

const configFile = vi.hoisted(() => ({ path: "" }))
vi.mock("./config", () => ({
	get audioConfigPath() {
		return configFile.path
	},
	audioConfig: () => JSON.parse(readFileSync(configFile.path, "utf8")) as { baseURL: string; model: string },
}))
const assets = vi.hoisted(() => ({ getAsset: vi.fn(), getAssetPath: vi.fn() }))
vi.mock("../chat/assets", () => assets)
let server: Server
let modelRepo = ""
let submissions = 0
let busy = false
let block = false
let inferenceStarted: () => void
const transcript = {
	transcript: "Καλημέρα",
	language: "Greek",
	durationMs: 1000,
	transcriptionModel: "Qwen3-ASR-1.7B",
	transcriptionStatus: "complete",
	segments: [{ startMs: 0, endMs: 1000, text: "Καλημέρα" }],
}

beforeEach(async () => {
	modelRepo = "Qwen/Qwen3-ASR-1.7B"
	submissions = 0
	busy = false
	block = false
	assets.getAsset.mockReset()
	assets.getAssetPath.mockReset()
	await mkdir(CLARA_DIR, { recursive: true })
	const wav = Buffer.alloc(44 + 32000)
	wav.write("RIFF", 0)
	wav.writeUInt32LE(wav.length - 8, 4)
	wav.write("WAVEfmt ", 8)
	wav.writeUInt32LE(16, 16)
	wav.writeUInt16LE(1, 20)
	wav.writeUInt16LE(1, 22)
	wav.writeUInt32LE(16000, 24)
	wav.writeUInt32LE(32000, 28)
	wav.writeUInt16LE(2, 32)
	wav.writeUInt16LE(16, 34)
	wav.write("data", 36)
	wav.writeUInt32LE(32000, 40)
	await writeFile(join(CLARA_DIR, "audio.wav"), wav)
	await writeFile(join(CLARA_DIR, "note.txt"), "text")
	server = createServer((request, response) => {
		void (async () => {
			response.setHeader("content-type", "application/json")
			if (request.url === "/v1/asr") {
				response.end(
					JSON.stringify({
						ok: true,
						model: modelRepo.split("/").at(-1),
						models: { repo: modelRepo, revision: "pinned" },
						backend: "transformers",
						device: "cpu",
						languages: ["Greek", "English"],
						defaults: { max_new_tokens: 1024, context: "" },
						chunk_seconds: 15,
					}),
				)
				return
			}
			for await (const _chunk of request) {
				/* Consume the request before simulating inference. */
			}
			submissions++
			if (block) {
				inferenceStarted()
				return
			}
			response.statusCode = busy ? 409 : 200
			response.end(
				JSON.stringify(
					busy ? { detail: "busy" } : { ...transcript, transcriptionModel: modelRepo.split("/").at(-1) },
				),
			)
		})().catch((error: unknown) => response.destroy(error instanceof Error ? error : new Error(String(error))))
	})
	server.listen(0, "127.0.0.1")
	await once(server, "listening")
	const address = server.address()
	if (!address || typeof address === "string") throw new Error("Missing test endpoint")
	configFile.path = join(CLARA_DIR, "audio-config.json")
	await writeFile(
		configFile.path,
		JSON.stringify({
			baseURL: `http://127.0.0.1:${address.port}`,
			model: "Qwen/Qwen3-ASR-1.7B",
			cacheDir: join(CLARA_DIR, "audio-transcription"),
			ffmpeg: "/usr/bin/ffmpeg",
			ffprobe: "/usr/bin/ffprobe",
			limits: {
				maxAudioBytes: 1073741824,
				maxResponseBytes: 67108864,
				maxRequestBytes: 4194304,
				maxDiagnosticBytes: 1048576,
				metadataTimeoutSeconds: 120,
				probeTimeoutSeconds: 600,
			},
		}),
	)
})
afterEach(async () => {
	server.closeAllConnections()
	await new Promise<void>((resolve) => server.close(() => resolve()))
})

describe("Go audio engine adapter", () => {
	it("returns identical fresh and cached 1.7B transcripts, including segments", async () => {
		const first = await transcribeAudio({ audioPath: "audio.wav" }, { language: "Greek" })
		const second = await transcribeAudio({ audioPath: "audio.wav" }, { language: "greek", max_new_tokens: 1024 })
		expect(first).toEqual({ ...transcript, language: "el" })
		expect(second).toEqual(first)
		expect(submissions).toBe(1)
	})
	it("selects a different model by editing the config file", async () => {
		const first = await transcribeAudio({ audioPath: "audio.wav" })
		const config = JSON.parse(readFileSync(configFile.path, "utf8")) as Record<string, unknown>
		modelRepo = "example/another-model"
		config.model = modelRepo
		await writeFile(configFile.path, JSON.stringify(config))
		const second = await transcribeAudio({ audioPath: "audio.wav" })
		expect(first.transcriptionModel).toBe("Qwen3-ASR-1.7B")
		expect(second.transcriptionModel).toBe("another-model")
		expect(await transcribeAudio({ audioPath: "audio.wav" })).toEqual(second)
		expect(submissions).toBe(2)
	})
	it("rejects a service that has not loaded the configured model", async () => {
		const config = JSON.parse(readFileSync(configFile.path, "utf8")) as Record<string, unknown>
		config.model = "example/not-loaded"
		await writeFile(configFile.path, JSON.stringify(config))
		await expect(transcribeAudio({ audioPath: "audio.wav" })).rejects.toThrow(/not loaded/)
		expect(submissions).toBe(0)
	})
	it("reports the actual backend identity through the same engine", async () => {
		expect(await audioTranscriptionStatus()).toMatchObject({
			ok: true,
			model: "Qwen3-ASR-1.7B",
			models: { repo: "Qwen/Qwen3-ASR-1.7B", revision: "pinned" },
		})
	})
	it("resolves an accessible owned asset", async () => {
		assets.getAsset.mockReturnValue({ mimeType: "audio/wav" })
		assets.getAssetPath.mockReturnValue(join(CLARA_DIR, "audio.wav"))
		expect(await transcribeAudio({ assetId: "owned" })).toMatchObject({ transcript: "Καλημέρα" })
		expect(assets.getAsset).toHaveBeenCalledWith("owned")
	})
	it.each([
		{},
		{ assetId: "owned", audioPath: "audio.wav" },
		{ assetId: "unavailable" },
		{ audioPath: "note.txt" },
		{ audioPath: "../outside.wav" },
	])("rejects inaccessible or ambiguous sources before inference: %j", async (input) => {
		await expect(transcribeAudio(input)).rejects.toThrow()
		expect(submissions).toBe(0)
	})
	it("reports contention without retrying", async () => {
		busy = true
		await expect(transcribeAudio({ audioPath: "audio.wav" })).rejects.toThrow(/busy/)
		expect(submissions).toBe(1)
	})
	it("cancels an active Go operation and closes its backend request", async () => {
		block = true
		const started = new Promise<void>((resolve) => {
			inferenceStarted = resolve
		})
		const controller = new AbortController()
		const pending = transcribeAudio({ audioPath: "audio.wav" }, {}, controller.signal)
		const outcome = expect(pending).rejects.toThrow(/cancelled/)
		await started
		controller.abort()
		await outcome
	})
})
