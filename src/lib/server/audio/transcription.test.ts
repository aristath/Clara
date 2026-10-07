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
	it("uses Qwen without Whisper and separates cache entries by recognition context and revision", async () => {
		const recognize = vi.fn().mockResolvedValue({
			transcript: "Καλημέρα",
			language: "el",
			durationMs: 1000,
			transcriptionModel: "Qwen3-ASR-1.7B",
			transcriptionStatus: "complete",
			segments: [{ startMs: 0, endMs: 1000, text: "Καλημέρα" }],
		})
		const status = vi.fn().mockResolvedValue({ ok: true, model: "Qwen3-ASR-1.7B", models: { revision: "pinned" } })
		vi.doMock("../integrations/asr", () => ({ recognizeWav: recognize, recognitionStatus: status }))
		try {
			const { relativePath, module, config } = await fixture()
			const qwen = {
				...config,
				backend: "qwen" as const,
				modelName: "Qwen3-ASR-1.7B",
				whisperCliPath: "/not-installed",
			}
			const run = vi.fn((command: string, args: string[]) => {
				if (command === config.ffprobePath)
					return Promise.resolve({
						stdout: JSON.stringify({ streams: [{ codec_type: "audio" }], format: { duration: "1" } }),
						stderr: "",
					})
				writeFileSync(args.at(-1)!, Buffer.alloc(100))
				return Promise.resolve({ stdout: "", stderr: "" })
			})
			await module.transcribeWorkspaceAudio(relativePath, "e".repeat(64), { config: qwen, runtime: { run } })
			await module.transcribeWorkspaceAudio(relativePath, "e".repeat(64), { config: qwen, runtime: { run } })
			expect(recognize).toHaveBeenCalledTimes(1)
			await module.transcribeWorkspaceAudio(relativePath, "e".repeat(64), {
				config: qwen,
				runtime: { run },
				recognition: { context: "Clara" },
			})
			expect(recognize).toHaveBeenCalledTimes(2)
			status.mockResolvedValue({ ok: true, model: "Qwen3-ASR-1.7B", models: { revision: "new-pinned" } })
			await module.transcribeWorkspaceAudio(relativePath, "e".repeat(64), { config: qwen, runtime: { run } })
			expect(recognize).toHaveBeenCalledTimes(3)
			expect(run.mock.calls.every(([command]) => command !== "/not-installed")).toBe(true)
		} finally {
			vi.doUnmock("../integrations/asr")
		}
	})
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

	it("transcribes a long meeting in bounded ordered chunks and caches timestamped segments", async () => {
		const { root, relativePath, module, config } = await fixture()
		const calls: { command: string; args: string[] }[] = []
		const runtime: import("./transcription").AudioTranscriptionRuntime = {
			run: (command, args) => {
				calls.push({ command, args })
				if (command === config.ffprobePath) {
					return Promise.resolve({
						stdout: JSON.stringify({ streams: [{}], format: { duration: "2700" } }),
						stderr: "",
					})
				}
				if (command === config.ffmpegPath) {
					writeFileSync(args.at(-1)!, Buffer.alloc(100))
					return Promise.resolve({ stdout: "", stderr: "" })
				}
				const outputBase = args[args.indexOf("-of") + 1]
				const index = Number(outputBase.slice(-4))
				writeFileSync(
					`${outputBase}.json`,
					JSON.stringify({
						result: { language: index === 1 ? "el" : "en" },
						transcription: [{ text: ` Part ${index + 1}. `, offsets: { from: 1_000, to: 899_000 } }],
					}),
				)
				return Promise.resolve({ stdout: "", stderr: "" })
			},
		}
		const audioSha = "7".repeat(64)

		const first = await module.transcribeWorkspaceAudio(relativePath, audioSha, {
			config,
			runtime,
			profile: "meeting",
		})
		const second = await module.transcribeWorkspaceAudio(relativePath, audioSha, {
			config,
			runtime,
			profile: "meeting",
		})

		expect(first).toEqual({
			transcript: "Part 1. Part 2. Part 3.",
			language: "en",
			durationMs: 2_700_000,
			transcriptionModel: "test-multilingual",
			transcriptionStatus: "complete",
			segments: [
				{ startMs: 1_000, endMs: 899_000, text: "Part 1." },
				{ startMs: 901_000, endMs: 1_799_000, text: "Part 2." },
				{ startMs: 1_801_000, endMs: 2_699_000, text: "Part 3." },
			],
		})
		expect(second).toEqual(first)
		expect(calls).toHaveLength(7)
		expect(
			calls.filter(({ command }) => command === config.ffmpegPath).map(({ args }) => args.slice(3, 7)),
		).toEqual([
			["-ss", "0.000", "-t", "900.000"],
			["-ss", "900.000", "-t", "900.000"],
			["-ss", "1800.000", "-t", "900.000"],
		])
		expect(readdirSync(join(root, "edge", "audio-transcripts"))).toEqual([
			`${audioSha}-${config.modelSha256!.slice(0, 16)}-meeting.json`,
		])
	})

	it("keeps the six-hour meeting boundary distinct from voice-note limits", async () => {
		const { relativePath, module, config } = await fixture()
		const runtime: import("./transcription").AudioTranscriptionRuntime = {
			run: () =>
				Promise.resolve({
					stdout: JSON.stringify({ streams: [{}], format: { duration: "21601" } }),
					stderr: "",
				}),
		}

		await expect(
			module.transcribeWorkspaceAudio(relativePath, "8".repeat(64), {
				config,
				runtime,
				profile: "meeting",
			}),
		).rejects.toMatchObject({ reason: "audio_too_long" })
	})

	it("resumes long-form inference from private completed chunks after a failure", async () => {
		const { root, relativePath, module, config } = await fixture()
		let failSecondChunk = true
		const whisperChunks: number[] = []
		const runtime: import("./transcription").AudioTranscriptionRuntime = {
			run: (command, args) => {
				if (command === config.ffprobePath) {
					return Promise.resolve({
						stdout: JSON.stringify({ streams: [{}], format: { duration: "1800" } }),
						stderr: "",
					})
				}
				if (command === config.ffmpegPath) {
					writeFileSync(args.at(-1)!, Buffer.alloc(100))
					return Promise.resolve({ stdout: "", stderr: "" })
				}
				const outputBase = args[args.indexOf("-of") + 1]
				const index = Number(outputBase.slice(-4))
				whisperChunks.push(index)
				if (index === 1 && failSecondChunk) {
					failSecondChunk = false
					return Promise.reject(new module.AudioTranscriptionError("transcription_timeout"))
				}
				writeFileSync(
					`${outputBase}.json`,
					JSON.stringify({
						result: { language: "en" },
						transcription: [{ text: `Chunk ${index}.`, offsets: { from: 0, to: 899_000 } }],
					}),
				)
				return Promise.resolve({ stdout: "", stderr: "" })
			},
		}
		const audioSha = "6".repeat(64)
		const options = { config, runtime, profile: "meeting" as const }

		await expect(module.transcribeWorkspaceAudio(relativePath, audioSha, options)).rejects.toMatchObject({
			reason: "transcription_timeout",
		})
		const cacheRoot = join(root, "edge", "audio-transcripts")
		expect(readdirSync(cacheRoot)).toContain(`${audioSha}-${config.modelSha256!.slice(0, 16)}-meeting.json.parts`)

		await expect(module.transcribeWorkspaceAudio(relativePath, audioSha, options)).resolves.toMatchObject({
			transcript: "Chunk 0. Chunk 1.",
		})
		expect(whisperChunks).toEqual([0, 1, 1])
		expect(readdirSync(cacheRoot)).toEqual([`${audioSha}-${config.modelSha256!.slice(0, 16)}-meeting.json`])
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
