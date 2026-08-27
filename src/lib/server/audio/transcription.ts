import { availableParallelism } from "node:os"
import { createHash } from "node:crypto"
import { spawn } from "node:child_process"
import { createReadStream } from "node:fs"
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises"
import { constants } from "node:fs"
import { isAbsolute, join, relative } from "node:path"
import { tmpdir } from "node:os"
import { edgeDir } from "../edge/identity"
import { inspectWorkspaceFile } from "../files/workspace"

const MAX_AUDIO_BYTES = 64 * 1024 * 1024
const MAX_DURATION_SECONDS = 30 * 60
const MAX_TRANSCRIPT_CHARS = 250_000
const MAX_CAPTURE_BYTES = 512 * 1024
const MAX_QUEUE_DEPTH = 4
const SHA256 = /^[0-9a-f]{64}$/i
const DEFAULT_MODEL_SHA256 = "1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b"

export interface AudioTranscript {
	transcript: string
	language: string | null
	durationMs: number
	transcriptionModel: string
	transcriptionStatus: "complete" | "no_speech"
}

export interface AudioTranscriptionConfig {
	ffmpegPath: string
	ffprobePath: string
	whisperCliPath: string
	modelPath: string
	modelSha256: string | null
	modelName: string
	threads: number
	conversionTimeoutMs: number
	transcriptionTimeoutMs: number
}

export interface AudioTranscriptionStatus {
	ok: boolean
	model: string
	threads: number
	modelSha256?: string
	reason?: string
}

export class AudioTranscriptionError extends Error {
	constructor(public readonly reason: string) {
		super(reason)
	}
}

interface CommandResult {
	stdout: string
	stderr: string
}

export interface AudioTranscriptionRuntime {
	run(command: string, args: string[], timeoutMs: number, signal?: AbortSignal): Promise<CommandResult>
}

const defaultRuntime: AudioTranscriptionRuntime = { run: runCommand }
let transcriptionTail = Promise.resolve()
let queuedTranscriptions = 0
let verifiedModel: {
	path: string
	expected: string | null
	actual: string
	size: number
	mtimeMs: number
} | null = null

interface AudioInput {
	absolutePath: string
	sizeBytes: number
	mimeType: string
}

/** Validate, convert, transcribe, and privately cache one verified workspace audio upload. */
export async function transcribeWorkspaceAudio(
	path: string,
	audioSha256: string,
	options: {
		config?: AudioTranscriptionConfig
		runtime?: AudioTranscriptionRuntime
		signal?: AbortSignal
	} = {},
): Promise<AudioTranscript> {
	const input = await inspectWorkspaceFile(path).catch(() => {
		throw new AudioTranscriptionError("audio_not_found")
	})
	return transcribeAudioInput(input, audioSha256, options)
}

/** Transcribe only a server-created pipe staging file, before it is published into Clara Files. */
export async function transcribePipeUploadAudio(
	stagedPath: string,
	mimeType: string,
	audioSha256: string,
	options: {
		config?: AudioTranscriptionConfig
		runtime?: AudioTranscriptionRuntime
		signal?: AbortSignal
	} = {},
): Promise<AudioTranscript> {
	const uploadsRoot = await realpath(join(edgeDir(), "uploads")).catch(() => {
		throw new AudioTranscriptionError("audio_not_found")
	})
	const absolutePath = await realpath(stagedPath).catch(() => {
		throw new AudioTranscriptionError("audio_not_found")
	})
	const child = relative(uploadsRoot, absolutePath)
	if (!child || child.startsWith("..") || isAbsolute(child)) throw new AudioTranscriptionError("audio_not_found")
	const info = await stat(absolutePath).catch(() => null)
	if (!info?.isFile()) throw new AudioTranscriptionError("audio_not_found")
	return transcribeAudioInput({ absolutePath, sizeBytes: info.size, mimeType }, audioSha256, options)
}

async function transcribeAudioInput(
	input: AudioInput,
	audioSha256: string,
	options: {
		config?: AudioTranscriptionConfig
		runtime?: AudioTranscriptionRuntime
		signal?: AbortSignal
	},
): Promise<AudioTranscript> {
	if (!SHA256.test(audioSha256)) throw new AudioTranscriptionError("invalid_audio_hash")
	if (input.sizeBytes <= 0 || input.sizeBytes > MAX_AUDIO_BYTES)
		throw new AudioTranscriptionError("audio_size_invalid")
	if (!input.mimeType.startsWith("audio/")) throw new AudioTranscriptionError("unsupported_audio")
	throwIfAborted(options.signal)
	if (queuedTranscriptions >= MAX_QUEUE_DEPTH) throw new AudioTranscriptionError("transcription_busy")
	queuedTranscriptions += 1
	const previous = transcriptionTail
	let release!: () => void
	const turn = new Promise<void>((resolve) => (release = resolve))
	transcriptionTail = previous.then(() => turn)
	try {
		await waitForTurn(previous, options.signal)
		throwIfAborted(options.signal)
		return await transcribeExclusive(
			input,
			audioSha256.toLowerCase(),
			options.config ?? transcriptionConfig(),
			options.runtime ?? defaultRuntime,
			options.signal,
		)
	} finally {
		queuedTranscriptions -= 1
		release()
	}
}

async function transcribeExclusive(
	input: AudioInput,
	audioSha256: string,
	config: AudioTranscriptionConfig,
	runtime: AudioTranscriptionRuntime,
	signal?: AbortSignal,
): Promise<AudioTranscript> {
	throwIfAborted(signal)
	await verifyRuntime(config)
	const modelSha256 = await verifyModel(config)
	const cachePath = await transcriptCachePath(audioSha256, modelSha256)
	const cached = await loadCachedTranscript(cachePath, audioSha256, modelSha256, config.modelName)
	if (cached) return cached

	const work = await mkdtemp(join(tmpdir(), "clara-audio-"))
	try {
		const probe = await probeAudio(input.absolutePath, config, runtime, signal)
		const wavPath = join(work, "audio.wav")
		await convertAudio(input.absolutePath, wavPath, config, runtime, signal)
		const outputBase = join(work, "transcript")
		await runWhisper(wavPath, outputBase, config, runtime, signal)
		const transcript = await parseWhisperJson(`${outputBase}.json`, probe.durationMs, config.modelName)
		await saveCachedTranscript(cachePath, audioSha256, modelSha256, transcript)
		return transcript
	} finally {
		await rm(work, { recursive: true, force: true })
	}
}

export function transcriptionConfig(env: NodeJS.ProcessEnv = process.env): AudioTranscriptionConfig {
	const defaultThreads = Math.max(1, Math.min(6, availableParallelism()))
	return {
		ffmpegPath: nonBlank(env.CLARA_FFMPEG_PATH, "/usr/bin/ffmpeg"),
		ffprobePath: nonBlank(env.CLARA_FFPROBE_PATH, "/usr/bin/ffprobe"),
		whisperCliPath: nonBlank(env.CLARA_WHISPER_CLI, "/var/home/aristath/whisper.cpp/build/bin/whisper-cli"),
		modelPath: nonBlank(
			env.CLARA_WHISPER_MODEL,
			"/var/home/aristath/.local/share/clara/models/whisper/ggml-small.bin",
		),
		modelSha256: normalizeExpectedHash(env.CLARA_WHISPER_MODEL_SHA256),
		modelName: nonBlank(env.CLARA_WHISPER_MODEL_NAME, "whisper-small-multilingual"),
		threads: boundedInteger(env.CLARA_WHISPER_THREADS, defaultThreads, 1, 32),
		conversionTimeoutMs: boundedInteger(env.CLARA_AUDIO_CONVERSION_TIMEOUT_MS, 120_000, 10_000, 10 * 60_000),
		transcriptionTimeoutMs: boundedInteger(
			env.CLARA_AUDIO_TRANSCRIPTION_TIMEOUT_MS,
			12 * 60_000,
			30_000,
			30 * 60_000,
		),
	}
}

/** Bounded readiness check for health/diagnostics; the verified model hash is memoized by file identity. */
export async function audioTranscriptionStatus(
	config: AudioTranscriptionConfig = transcriptionConfig(),
): Promise<AudioTranscriptionStatus> {
	try {
		await verifyRuntime(config)
		const modelSha256 = await verifyModel(config)
		return { ok: true, model: config.modelName, threads: config.threads, modelSha256 }
	} catch (error) {
		return {
			ok: false,
			model: config.modelName,
			threads: config.threads,
			reason: error instanceof AudioTranscriptionError ? error.reason : "transcription_unavailable",
		}
	}
}

async function verifyRuntime(config: AudioTranscriptionConfig): Promise<void> {
	try {
		await Promise.all([
			access(config.ffmpegPath, constants.X_OK),
			access(config.ffprobePath, constants.X_OK),
			access(config.whisperCliPath, constants.X_OK),
		])
	} catch {
		throw new AudioTranscriptionError("transcription_unavailable")
	}
}

async function verifyModel(config: AudioTranscriptionConfig): Promise<string> {
	const expected = config.modelSha256 ?? (config.modelPath.endsWith("/ggml-small.bin") ? DEFAULT_MODEL_SHA256 : null)
	const info = await stat(config.modelPath).catch(() => null)
	if (!info?.isFile() || info.size < 1024 * 1024) throw new AudioTranscriptionError("transcription_model_unavailable")
	if (
		verifiedModel?.path === config.modelPath &&
		verifiedModel.expected === expected &&
		verifiedModel.size === info.size &&
		verifiedModel.mtimeMs === info.mtimeMs
	) {
		return verifiedModel.actual
	}
	const actual = await sha256File(config.modelPath)
	if (expected && actual !== expected) throw new AudioTranscriptionError("transcription_model_checksum_mismatch")
	verifiedModel = { path: config.modelPath, expected, actual, size: info.size, mtimeMs: info.mtimeMs }
	return actual
}

async function probeAudio(
	path: string,
	config: AudioTranscriptionConfig,
	runtime: AudioTranscriptionRuntime,
	signal?: AbortSignal,
): Promise<{ durationMs: number }> {
	const result = await runtime
		.run(
			config.ffprobePath,
			[
				"-v",
				"error",
				"-select_streams",
				"a:0",
				"-show_entries",
				"stream=codec_type:format=duration",
				"-of",
				"json",
				path,
			],
			config.conversionTimeoutMs,
			signal,
		)
		.catch(mapCommandFailure)
	let parsed: unknown
	try {
		parsed = JSON.parse(result.stdout)
	} catch {
		throw new AudioTranscriptionError("audio_invalid")
	}
	if (
		!isObject(parsed) ||
		!Array.isArray(parsed.streams) ||
		parsed.streams.length === 0 ||
		!isObject(parsed.format)
	) {
		throw new AudioTranscriptionError("audio_invalid")
	}
	const duration = Number(parsed.format.duration)
	if (!Number.isFinite(duration) || duration <= 0) throw new AudioTranscriptionError("audio_invalid")
	if (duration > MAX_DURATION_SECONDS + 0.5) throw new AudioTranscriptionError("audio_too_long")
	return { durationMs: Math.round(duration * 1000) }
}

async function convertAudio(
	input: string,
	output: string,
	config: AudioTranscriptionConfig,
	runtime: AudioTranscriptionRuntime,
	signal?: AbortSignal,
): Promise<void> {
	await runtime
		.run(
			config.ffmpegPath,
			[
				"-nostdin",
				"-v",
				"error",
				"-i",
				input,
				"-map",
				"0:a:0",
				"-vn",
				"-sn",
				"-dn",
				"-ac",
				"1",
				"-ar",
				"16000",
				"-c:a",
				"pcm_s16le",
				"-y",
				output,
			],
			config.conversionTimeoutMs,
			signal,
		)
		.catch(mapCommandFailure)
	const converted = await stat(output).catch(() => null)
	if (!converted?.isFile() || converted.size <= 44) throw new AudioTranscriptionError("audio_invalid")
}

async function runWhisper(
	input: string,
	outputBase: string,
	config: AudioTranscriptionConfig,
	runtime: AudioTranscriptionRuntime,
	signal?: AbortSignal,
): Promise<void> {
	await runtime
		.run(
			config.whisperCliPath,
			[
				"-m",
				config.modelPath,
				"-f",
				input,
				"-l",
				"auto",
				"-t",
				String(config.threads),
				"-np",
				"-oj",
				"-of",
				outputBase,
			],
			config.transcriptionTimeoutMs,
			signal,
		)
		.catch(mapCommandFailure)
}

async function parseWhisperJson(path: string, durationMs: number, modelName: string): Promise<AudioTranscript> {
	const raw = await readFile(path, "utf8").catch(() => {
		throw new AudioTranscriptionError("transcription_failed")
	})
	let parsed: unknown
	try {
		parsed = JSON.parse(raw)
	} catch {
		throw new AudioTranscriptionError("transcription_failed")
	}
	if (!isObject(parsed) || !Array.isArray(parsed.transcription))
		throw new AudioTranscriptionError("transcription_failed")
	const transcript = parsed.transcription
		.map((segment) => (isObject(segment) && typeof segment.text === "string" ? segment.text.trim() : ""))
		.filter(Boolean)
		.join(" ")
		.replace(/\s+/g, " ")
		.trim()
	if (transcript.length > MAX_TRANSCRIPT_CHARS) throw new AudioTranscriptionError("transcript_too_large")
	const result = isObject(parsed.result) ? parsed.result : null
	const language =
		typeof result?.language === "string" && /^[a-z]{2,3}$/i.test(result.language)
			? result.language.toLowerCase()
			: null
	return {
		transcript,
		language,
		durationMs,
		transcriptionModel: modelName,
		transcriptionStatus: transcript ? "complete" : "no_speech",
	}
}

async function transcriptCachePath(audioSha256: string, modelSha256: string): Promise<string> {
	const directory = join(edgeDir(), "audio-transcripts")
	await mkdir(directory, { recursive: true, mode: 0o700 })
	await chmod(directory, 0o700)
	return join(directory, `${audioSha256}-${modelSha256.slice(0, 16)}.json`)
}

async function loadCachedTranscript(
	path: string,
	audioSha256: string,
	modelSha256: string,
	modelName: string,
): Promise<AudioTranscript | null> {
	try {
		const value: unknown = JSON.parse(await readFile(path, "utf8"))
		if (!isObject(value) || value.audioSha256 !== audioSha256 || value.modelSha256 !== modelSha256) return null
		if (
			typeof value.transcript !== "string" ||
			value.transcript.length > MAX_TRANSCRIPT_CHARS ||
			typeof value.durationMs !== "number" ||
			!Number.isFinite(value.durationMs) ||
			value.durationMs <= 0 ||
			value.durationMs > (MAX_DURATION_SECONDS + 0.5) * 1000 ||
			value.transcriptionModel !== modelName ||
			(value.language !== null &&
				(typeof value.language !== "string" || !/^[a-z]{2,3}$/i.test(value.language))) ||
			(value.transcriptionStatus !== "complete" && value.transcriptionStatus !== "no_speech")
		) {
			return null
		}
		if ((value.transcriptionStatus === "complete") !== value.transcript.trim().length > 0) return null
		return {
			transcript: value.transcript,
			language: typeof value.language === "string" ? value.language : null,
			durationMs: value.durationMs,
			transcriptionModel: value.transcriptionModel,
			transcriptionStatus: value.transcriptionStatus,
		}
	} catch {
		return null
	}
}

async function saveCachedTranscript(
	path: string,
	audioSha256: string,
	modelSha256: string,
	transcript: AudioTranscript,
): Promise<void> {
	const temporary = `${path}.${process.pid}.tmp`
	try {
		await writeFile(temporary, JSON.stringify({ version: 1, audioSha256, modelSha256, ...transcript }), {
			mode: 0o600,
		})
		await rename(temporary, path)
	} finally {
		await rm(temporary, { force: true })
	}
}

async function sha256File(path: string): Promise<string> {
	const hash = createHash("sha256")
	for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer)
	return hash.digest("hex")
}

function runCommand(command: string, args: string[], timeoutMs: number, signal?: AbortSignal): Promise<CommandResult> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new AudioTranscriptionError("transcription_cancelled"))
			return
		}
		const child = spawn(command, args, { shell: false, stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
		const stdout: Buffer[] = []
		const stderr: Buffer[] = []
		let stdoutBytes = 0
		let stderrBytes = 0
		let settled = false
		const finish = (work: () => void) => {
			if (settled) return
			settled = true
			clearTimeout(timer)
			signal?.removeEventListener("abort", abort)
			work()
		}
		const abort = () => {
			if (settled) return
			child.kill("SIGKILL")
			finish(() => reject(new AudioTranscriptionError("transcription_cancelled")))
		}
		const timer = setTimeout(() => {
			if (settled) return
			child.kill("SIGKILL")
			finish(() => reject(new AudioTranscriptionError("transcription_timeout")))
		}, timeoutMs)
		signal?.addEventListener("abort", abort, { once: true })
		const append = (target: Buffer[], currentBytes: number, chunk: Buffer): number => {
			if (currentBytes + chunk.byteLength > MAX_CAPTURE_BYTES) {
				child.kill("SIGKILL")
				throw new AudioTranscriptionError("transcription_output_too_large")
			}
			target.push(Buffer.from(chunk))
			return currentBytes + chunk.byteLength
		}
		child.stdout.on("data", (chunk: Buffer) => {
			try {
				stdoutBytes = append(stdout, stdoutBytes, chunk)
			} catch (error) {
				finish(() => reject(error instanceof Error ? error : new Error("transcription_output_too_large")))
			}
		})
		child.stderr.on("data", (chunk: Buffer) => {
			try {
				stderrBytes = append(stderr, stderrBytes, chunk)
			} catch (error) {
				finish(() => reject(error instanceof Error ? error : new Error("transcription_output_too_large")))
			}
		})
		child.once("error", () => {
			finish(() => reject(new AudioTranscriptionError("transcription_unavailable")))
		})
		child.once("close", (code, signal) => {
			if (settled) return
			if (code !== 0) {
				finish(() =>
					reject(new AudioTranscriptionError(signal ? "transcription_timeout" : "transcription_failed")),
				)
				return
			}
			finish(() =>
				resolve({
					stdout: Buffer.concat(stdout, stdoutBytes).toString("utf8"),
					stderr: Buffer.concat(stderr, stderrBytes).toString("utf8"),
				}),
			)
		})
	})
}

function waitForTurn(previous: Promise<void>, signal?: AbortSignal): Promise<void> {
	if (!signal) return previous
	if (signal.aborted) return Promise.reject(new AudioTranscriptionError("transcription_cancelled"))
	return new Promise((resolve, reject) => {
		const abort = () => reject(new AudioTranscriptionError("transcription_cancelled"))
		signal.addEventListener("abort", abort, { once: true })
		previous.then(
			() => {
				signal.removeEventListener("abort", abort)
				resolve()
			},
			(error: unknown) => {
				signal.removeEventListener("abort", abort)
				reject(error instanceof Error ? error : new Error("transcription_queue_failed"))
			},
		)
	})
}

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) throw new AudioTranscriptionError("transcription_cancelled")
}

function mapCommandFailure(error: unknown): never {
	if (error instanceof AudioTranscriptionError) throw error
	throw new AudioTranscriptionError("transcription_failed")
}

function boundedInteger(value: string | undefined, fallback: number, min: number, max: number): number {
	const parsed = value && /^\d+$/.test(value.trim()) ? Number(value) : fallback
	return Number.isSafeInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback
}

function normalizeExpectedHash(value: string | undefined): string | null {
	if (value == null || value.trim() === "") return null
	const normalized = value.trim().toLowerCase()
	if (!SHA256.test(normalized)) throw new AudioTranscriptionError("invalid_transcription_model_hash")
	return normalized
}

function nonBlank(value: string | undefined, fallback: string): string {
	const trimmed = value?.trim()
	return trimmed && trimmed.length > 0 ? trimmed : fallback
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}
