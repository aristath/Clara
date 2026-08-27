import { createHash } from "node:crypto"
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"

const roots: string[] = []

afterEach(() => {
	vi.resetModules()
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

async function fixture(extension = ".m4a") {
	const root = mkdtempSync(join(tmpdir(), "clara-transcription-"))
	roots.push(root)
	mkdirSync(join(root, "Incoming", "Android"), { recursive: true })
	const relativePath = `Incoming/Android/voice${extension}`
	writeFileSync(join(root, relativePath), Buffer.alloc(4_096, 7))
	const tools = join(root, "tools")
	mkdirSync(tools)
	for (const name of ["ffmpeg", "ffprobe", "whisper-cli"]) {
		writeFileSync(join(tools, name), "#!/bin/sh\nexit 0\n")
		chmodSync(join(tools, name), 0o755)
	}
	const modelPath = join(root, "ggml-test.bin")
	const model = Buffer.alloc(1024 * 1024 + 1, 3)
	writeFileSync(modelPath, model)
	const modelSha256 = createHash("sha256").update(model).digest("hex")
	vi.doMock("../core/paths.ts", () => ({
		CLARA_DIR: root,
		USERS_DIR: join(root, "users"),
		SHARED_DIR: join(root, "shared"),
	}))
	const module = await import("./transcription")
	const config: import("./transcription").AudioTranscriptionConfig = {
		ffmpegPath: join(tools, "ffmpeg"),
		ffprobePath: join(tools, "ffprobe"),
		whisperCliPath: join(tools, "whisper-cli"),
		modelPath,
		modelSha256,
		modelName: "test-multilingual",
		threads: 2,
		conversionTimeoutMs: 10_000,
		transcriptionTimeoutMs: 10_000,
	}
	return { root, relativePath, module, config }
}

describe("private audio transcription", () => {
	it("converts, transcribes, reports language, and reuses a hash-bound private cache", async () => {
		const { root, relativePath, module, config } = await fixture()
		const calls: string[] = []
		const runtime: import("./transcription").AudioTranscriptionRuntime = {
			run: (command, args) => {
				calls.push(command)
				if (command === config.ffprobePath) {
					return Promise.resolve({
						stdout: JSON.stringify({ streams: [{ codec_type: "audio" }], format: { duration: "12.345" } }),
						stderr: "",
					})
				}
				if (command === config.ffmpegPath) {
					writeFileSync(args.at(-1)!, Buffer.alloc(100))
					return Promise.resolve({ stdout: "", stderr: "" })
				}
				const outputBase = args[args.indexOf("-of") + 1]
				writeFileSync(
					`${outputBase}.json`,
					JSON.stringify({
						result: { language: "el" },
						transcription: [{ text: " Καλημέρα " }, { text: " Κλάρα. " }],
					}),
				)
				return Promise.resolve({ stdout: "", stderr: "model output" })
			},
		}
		const audioSha = "a".repeat(64)

		const first = await module.transcribeWorkspaceAudio(relativePath, audioSha, { config, runtime })
		const second = await module.transcribeWorkspaceAudio(relativePath, audioSha, { config, runtime })

		expect(first).toEqual({
			transcript: "Καλημέρα Κλάρα.",
			language: "el",
			durationMs: 12_345,
			transcriptionModel: "test-multilingual",
			transcriptionStatus: "complete",
		})
		expect(second).toEqual(first)
		expect(calls).toEqual([config.ffprobePath, config.ffmpegPath, config.whisperCliPath])
		const cacheDirectory = join(root, "edge", "audio-transcripts")
		const cacheFiles = readdirSync(cacheDirectory)
		expect(cacheFiles).toHaveLength(1)
		expect(statSync(cacheDirectory).mode & 0o777).toBe(0o700)
		expect(statSync(join(cacheDirectory, cacheFiles[0])).mode & 0o777).toBe(0o600)
	})

	it("rejects non-audio workspace content before invoking any process", async () => {
		const { relativePath, module, config } = await fixture(".txt")
		const run = vi.fn()
		const runtime = { run }

		await expect(
			module.transcribeWorkspaceAudio(relativePath, "b".repeat(64), { config, runtime }),
		).rejects.toMatchObject({
			reason: "unsupported_audio",
		})
		expect(run).not.toHaveBeenCalled()
	})

	it("enforces the recording duration before conversion", async () => {
		const { relativePath, module, config } = await fixture()
		const run = vi.fn(() =>
			Promise.resolve({
				stdout: JSON.stringify({ streams: [{ codec_type: "audio" }], format: { duration: "1801" } }),
				stderr: "",
			}),
		)
		const runtime: import("./transcription").AudioTranscriptionRuntime = { run }

		await expect(
			module.transcribeWorkspaceAudio(relativePath, "c".repeat(64), { config, runtime }),
		).rejects.toMatchObject({
			reason: "audio_too_long",
		})
		expect(run).toHaveBeenCalledTimes(1)
	})

	it("distinguishes a valid silent recording from a failed transcription", async () => {
		const { relativePath, module, config } = await fixture()
		const runtime: import("./transcription").AudioTranscriptionRuntime = {
			run: (command, args) => {
				if (command === config.ffprobePath) {
					return Promise.resolve({
						stdout: JSON.stringify({ streams: [{}], format: { duration: "2" } }),
						stderr: "",
					})
				}
				if (command === config.ffmpegPath) writeFileSync(args.at(-1)!, Buffer.alloc(100))
				else
					writeFileSync(
						`${args[args.indexOf("-of") + 1]}.json`,
						JSON.stringify({ result: {}, transcription: [] }),
					)
				return Promise.resolve({ stdout: "", stderr: "" })
			},
		}

		await expect(
			module.transcribeWorkspaceAudio(relativePath, "d".repeat(64), { config, runtime }),
		).resolves.toMatchObject({
			transcript: "",
			language: null,
			transcriptionStatus: "no_speech",
		})
	})

	it("aborts active local inference without poisoning the serialized queue", async () => {
		const { relativePath, module, config } = await fixture()
		const controller = new AbortController()
		let signalInferenceStarted!: () => void
		const inferenceStarted = new Promise<void>((resolve) => (signalInferenceStarted = resolve))
		const runtime: import("./transcription").AudioTranscriptionRuntime = {
			run: (command, args, _timeoutMs, signal) => {
				if (command === config.ffprobePath) {
					return Promise.resolve({
						stdout: JSON.stringify({ streams: [{}], format: { duration: "2" } }),
						stderr: "",
					})
				}
				if (command === config.ffmpegPath) {
					writeFileSync(args.at(-1)!, Buffer.alloc(100))
					return Promise.resolve({ stdout: "", stderr: "" })
				}
				signalInferenceStarted()
				return new Promise((_resolve, reject) => {
					signal?.addEventListener(
						"abort",
						() => reject(new module.AudioTranscriptionError("transcription_cancelled")),
						{ once: true },
					)
				})
			},
		}
		const pending = module.transcribeWorkspaceAudio(relativePath, "e".repeat(64), {
			config,
			runtime,
			signal: controller.signal,
		})

		await inferenceStarted
		controller.abort()

		await expect(pending).rejects.toMatchObject({ reason: "transcription_cancelled" })
	})

	it("refuses pipe staging paths outside Clara's private upload area", async () => {
		const { root, module, config } = await fixture()
		mkdirSync(join(root, "edge", "uploads"), { recursive: true })
		writeFileSync(join(root, "voice.m4a"), Buffer.alloc(4_096, 9))

		await expect(
			module.transcribePipeUploadAudio(join(root, "voice.m4a"), "audio/mp4", "f".repeat(64), { config }),
		).rejects.toMatchObject({ reason: "audio_not_found" })
	})

	it("rechecks a changed model and reports integrity failure through health", async () => {
		const { module, config } = await fixture()

		await expect(module.audioTranscriptionStatus(config)).resolves.toMatchObject({
			ok: true,
			model: "test-multilingual",
			modelSha256: config.modelSha256,
		})
		writeFileSync(config.modelPath, Buffer.alloc(1024 * 1024 + 1, 4))
		const changed = new Date(Date.now() + 2_000)
		utimesSync(config.modelPath, changed, changed)

		await expect(module.audioTranscriptionStatus(config)).resolves.toMatchObject({
			ok: false,
			reason: "transcription_model_checksum_mismatch",
		})
	})

	it("bounds queued inference and lets every queued caller cancel", async () => {
		const { relativePath, module, config } = await fixture()
		let markStarted!: () => void
		const started = new Promise<void>((resolve) => (markStarted = resolve))
		const runtime: import("./transcription").AudioTranscriptionRuntime = {
			run: (_command, _args, _timeoutMs, signal) =>
				new Promise((_resolve, reject) => {
					markStarted()
					signal?.addEventListener(
						"abort",
						() => reject(new module.AudioTranscriptionError("transcription_cancelled")),
						{ once: true },
					)
				}),
		}
		const controllers = Array.from({ length: 4 }, () => new AbortController())
		const accepted = controllers.map((controller, index) =>
			module.transcribeWorkspaceAudio(relativePath, String(index + 1).repeat(64), {
				config,
				runtime,
				signal: controller.signal,
			}),
		)
		await started
		await new Promise<void>((resolve) => setImmediate(resolve))

		await expect(
			module.transcribeWorkspaceAudio(relativePath, "9".repeat(64), { config, runtime }),
		).rejects.toMatchObject({ reason: "transcription_busy" })

		controllers.forEach((controller) => controller.abort())
		const outcomes = await Promise.allSettled(accepted)
		expect(outcomes).toHaveLength(4)
		expect(outcomes.every((outcome) => outcome.status === "rejected")).toBe(true)
	})
})
