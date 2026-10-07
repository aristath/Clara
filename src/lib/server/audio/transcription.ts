import { availableParallelism } from "node:os"
import { createHash } from "node:crypto"
import { spawn } from "node:child_process"
import { createReadStream } from "node:fs"
import {
	access,
	chmod,
	mkdir,
	mkdtemp,
	readFile,
	readdir,
	realpath,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises"
import { constants } from "node:fs"
import { isAbsolute, join, relative } from "node:path"
import { tmpdir } from "node:os"
import { recognizeWav, recognitionStatus, type RecognitionOptions } from "../integrations/asr"
import { edgeDir } from "../edge/identity"
import { inspectWorkspaceFile } from "../files/workspace"

const VOICE_NOTE_MAX_AUDIO_BYTES = 64 * 1024 * 1024
const VOICE_NOTE_MAX_DURATION_SECONDS = 30 * 60
const MEETING_MAX_AUDIO_BYTES = 256 * 1024 * 1024
const MEETING_MAX_DURATION_SECONDS = 6 * 60 * 60
const VOICE_NOTE_MAX_TRANSCRIPT_CHARS = 250_000
const MEETING_MAX_TRANSCRIPT_CHARS = 1_000_000
const MEETING_CHUNK_SECONDS = 15 * 60
const PARTIAL_TRANSCRIPT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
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
	segments?: AudioTranscriptSegment[]
}

export interface AudioTranscriptSegment {
	startMs: number
	endMs: number
	text: string
}

export type AudioTranscriptionProfile = "voice_note" | "meeting"

export interface AudioTranscriptionConfig {
	backend?: "whisper" | "qwen"
	recognition?: RecognitionOptions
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
		profile?: AudioTranscriptionProfile
		recognition?: RecognitionOptions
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
		profile?: AudioTranscriptionProfile
		recognition?: RecognitionOptions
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

/** An owned chat recording follows the same bounded, private transcription path. */
export async function transcribeOwnedAudioAsset(
	assetId: string,
	options: Parameters<typeof transcribeWorkspaceAudio>[2] = {},
): Promise<AudioTranscript> {
	const { getAsset, getAssetPath } = await import("../chat/assets")
	const asset = getAsset(assetId),
		path = getAssetPath(assetId)
	if (!asset || !path) throw new AudioTranscriptionError("audio_not_found")
	const info = await stat(path)
	const hash = await sha256File(path)
	return transcribeAudioInput({ absolutePath: path, sizeBytes: info.size, mimeType: asset.mimeType }, hash, options)
}

async function recognitionFingerprint(config: AudioTranscriptionConfig): Promise<string> {
	const status = await recognitionStatus()
	if (!status.ok) throw new AudioTranscriptionError("transcription_unavailable")
	return createHash("sha256")
		.update(
			JSON.stringify({
				model: status.model,
				revision: status.models.revision,
				options: config.recognition ?? {},
				backend: status.backend ?? "transformers",
				chunkSeconds: status.chunk_seconds ?? 30,
			}),
		)
		.digest("hex")
}

async function transcribeAudioInput(
	input: AudioInput,
	audioSha256: string,
	options: {
		config?: AudioTranscriptionConfig
		runtime?: AudioTranscriptionRuntime
		signal?: AbortSignal
		profile?: AudioTranscriptionProfile
		recognition?: RecognitionOptions
	},
): Promise<AudioTranscript> {
	const profile = options.profile ?? "voice_note"
	const limits = audioTranscriptionLimits(profile)
	if (!SHA256.test(audioSha256)) throw new AudioTranscriptionError("invalid_audio_hash")
	if (input.sizeBytes <= 0 || input.sizeBytes > limits.maxAudioBytes)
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
			profile,
			{
				...(options.config ?? transcriptionConfig()),
				...(options.recognition ? { recognition: options.recognition } : {}),
			},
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
	profile: AudioTranscriptionProfile,
	config: AudioTranscriptionConfig,
	runtime: AudioTranscriptionRuntime,
	signal?: AbortSignal,
): Promise<AudioTranscript> {
	throwIfAborted(signal)
	await verifyRuntime(config)
	const modelSha256 = config.backend === "qwen" ? await recognitionFingerprint(config) : await verifyModel(config)
	const cachePath = await transcriptCachePath(audioSha256, modelSha256, profile)
	const cached = await loadCachedTranscript(cachePath, audioSha256, modelSha256, config.modelName, profile)
	if (cached) {
		if (profile === "meeting") await rm(`${cachePath}.parts`, { recursive: true, force: true })
		return cached
	}

	const work = await mkdtemp(join(tmpdir(), "clara-audio-"))
	try {
		const probe = await probeAudio(input.absolutePath, config, runtime, profile, signal)
		const transcript =
			profile === "meeting"
				? await transcribeMeeting(
						input.absolutePath,
						work,
						`${cachePath}.parts`,
						audioSha256,
						modelSha256,
						probe.durationMs,
						config,
						runtime,
						signal,
					)
				: await transcribeVoiceNote(input.absolutePath, work, probe.durationMs, config, runtime, signal)
		await saveCachedTranscript(cachePath, audioSha256, modelSha256, profile, transcript)
		if (profile === "meeting") await rm(`${cachePath}.parts`, { recursive: true, force: true })
		return transcript
	} finally {
		await rm(work, { recursive: true, force: true })
	}
}

export function transcriptionConfig(env: NodeJS.ProcessEnv = process.env): AudioTranscriptionConfig {
	const defaultThreads = Math.max(1, Math.min(6, availableParallelism()))
	const backend = env.CLARA_ASR_BACKEND === "qwen" ? "qwen" : "whisper"
	return {
		backend,
		ffmpegPath: nonBlank(env.CLARA_FFMPEG_PATH, "/usr/bin/ffmpeg"),
		ffprobePath: nonBlank(env.CLARA_FFPROBE_PATH, "/usr/bin/ffprobe"),
		whisperCliPath: nonBlank(env.CLARA_WHISPER_CLI, "/var/home/aristath/whisper.cpp/build/bin/whisper-cli"),
		modelPath: nonBlank(
			env.CLARA_WHISPER_MODEL,
			"/var/home/aristath/.local/share/clara/models/whisper/ggml-small.bin",
		),
		modelSha256: normalizeExpectedHash(env.CLARA_WHISPER_MODEL_SHA256),
		modelName:
			backend === "qwen"
				? "Qwen3-ASR-1.7B"
				: nonBlank(env.CLARA_WHISPER_MODEL_NAME, "whisper-small-multilingual"),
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
		if (config.backend === "qwen") {
			const status = await recognitionStatus()
			return {
				ok: status.ok,
				model: status.model,
				threads: 4,
				...(status.ok ? {} : { reason: "transcription_unavailable" }),
			}
		}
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
			...(config.backend === "qwen" ? [] : [access(config.whisperCliPath, constants.X_OK)]),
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
	profile: AudioTranscriptionProfile,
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
	if (duration > audioTranscriptionLimits(profile).maxDurationSeconds + 0.5)
		throw new AudioTranscriptionError("audio_too_long")
	return { durationMs: Math.round(duration * 1000) }
}

async function transcribeVoiceNote(
	input: string,
	work: string,
	durationMs: number,
	config: AudioTranscriptionConfig,
	runtime: AudioTranscriptionRuntime,
	signal?: AbortSignal,
): Promise<AudioTranscript> {
	const wavPath = join(work, "audio.wav")
	await convertAudio(input, wavPath, config, runtime, signal)
	if (config.backend === "qwen") return recognizeWav(wavPath, config.recognition, signal)
	const outputBase = join(work, "transcript")
	await runWhisper(wavPath, outputBase, config, runtime, signal)
	return parseWhisperJson(
		`${outputBase}.json`,
		durationMs,
		config.modelName,
		0,
		VOICE_NOTE_MAX_TRANSCRIPT_CHARS,
		false,
	)
}

async function transcribeMeeting(
	input: string,
	work: string,
	partsDirectory: string,
	audioSha256: string,
	modelSha256: string,
	durationMs: number,
	config: AudioTranscriptionConfig,
	runtime: AudioTranscriptionRuntime,
	signal?: AbortSignal,
): Promise<AudioTranscript> {
	await prepareMeetingPartsDirectory(partsDirectory)
	const durationSeconds = durationMs / 1000
	const chunks = Math.ceil(durationSeconds / MEETING_CHUNK_SECONDS)
	const transcripts: AudioTranscript[] = []
	for (let index = 0; index < chunks; index += 1) {
		throwIfAborted(signal)
		const startSeconds = index * MEETING_CHUNK_SECONDS
		const chunkSeconds = Math.min(MEETING_CHUNK_SECONDS, durationSeconds - startSeconds)
		const wavPath = join(work, `meeting-${String(index).padStart(4, "0")}.wav`)
		const outputBase = join(work, `meeting-${String(index).padStart(4, "0")}`)
		const startMs = Math.round(startSeconds * 1000)
		const chunkDurationMs = Math.round(chunkSeconds * 1000)
		const partPath = join(partsDirectory, `${String(index).padStart(4, "0")}.json`)
		const cached = await loadMeetingPart(
			partPath,
			audioSha256,
			modelSha256,
			config.modelName,
			index,
			startMs,
			chunkDurationMs,
		)
		if (cached) {
			transcripts.push(cached)
			continue
		}
		try {
			await convertAudio(input, wavPath, config, runtime, signal, startSeconds, chunkSeconds)
			if (config.backend !== "qwen") await runWhisper(wavPath, outputBase, config, runtime, signal)
			const chunk =
				config.backend === "qwen"
					? await recognizeWav(wavPath, config.recognition, signal).then((value) => ({
							...value,
							segments: value.segments?.map((segment) => ({
								...segment,
								startMs: segment.startMs + startMs,
								endMs: segment.endMs + startMs,
							})),
						}))
					: await parseWhisperJson(
							`${outputBase}.json`,
							chunkDurationMs,
							config.modelName,
							startMs,
							MEETING_MAX_TRANSCRIPT_CHARS,
							true,
						)
			await saveMeetingPart(partPath, audioSha256, modelSha256, index, startMs, chunk)
			transcripts.push(chunk)
		} finally {
			await Promise.all([rm(wavPath, { force: true }), rm(`${outputBase}.json`, { force: true })])
		}
	}
	const transcript = transcripts
		.map((chunk) => chunk.transcript)
		.filter(Boolean)
		.join(" ")
		.trim()
	if (transcript.length > MEETING_MAX_TRANSCRIPT_CHARS) throw new AudioTranscriptionError("transcript_too_large")
	const languages = transcripts
		.map((chunk) => chunk.language)
		.filter((language): language is string => language !== null)
	return {
		transcript,
		language: mostFrequent(languages),
		durationMs,
		transcriptionModel: config.modelName,
		transcriptionStatus: transcript ? "complete" : "no_speech",
		segments: transcripts.flatMap((chunk) => chunk.segments ?? []),
	}
}

async function convertAudio(
	input: string,
	output: string,
	config: AudioTranscriptionConfig,
	runtime: AudioTranscriptionRuntime,
	signal?: AbortSignal,
	startSeconds?: number,
	durationSeconds?: number,
): Promise<void> {
	const slice =
		startSeconds === undefined || durationSeconds === undefined
			? []
			: ["-ss", startSeconds.toFixed(3), "-t", durationSeconds.toFixed(3)]
	await runtime
		.run(
			config.ffmpegPath,
			[
				"-nostdin",
				"-v",
				"error",
				...slice,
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

async function parseWhisperJson(
	path: string,
	durationMs: number,
	modelName: string,
	baseOffsetMs: number,
	maxTranscriptChars: number,
	includeSegments: boolean,
): Promise<AudioTranscript> {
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
	const sourceSegments = parsed.transcription.filter(isObject)
	const transcript = sourceSegments
		.map((segment) => (typeof segment.text === "string" ? segment.text.trim() : ""))
		.filter(Boolean)
		.join(" ")
		.replace(/\s+/g, " ")
		.trim()
	if (transcript.length > maxTranscriptChars) throw new AudioTranscriptionError("transcript_too_large")
	const result = isObject(parsed.result) ? parsed.result : null
	const language =
		typeof result?.language === "string" && /^[a-z]{2,3}$/i.test(result.language)
			? result.language.toLowerCase()
			: null
	const segments =
		includeSegments && transcript
			? normalizedSegments(sourceSegments, transcript, baseOffsetMs, durationMs)
			: undefined
	return {
		transcript,
		language,
		durationMs,
		transcriptionModel: modelName,
		transcriptionStatus: transcript ? "complete" : "no_speech",
		...(segments ? { segments } : {}),
	}
}

function normalizedSegments(
	segments: Record<string, unknown>[],
	fallbackText: string,
	baseOffsetMs: number,
	durationMs: number,
): AudioTranscriptSegment[] {
	const normalized = segments.flatMap((segment) => {
		const text = typeof segment.text === "string" ? segment.text.trim().replace(/\s+/g, " ") : ""
		if (!text) return []
		const offsets = isObject(segment.offsets) ? segment.offsets : null
		const from = typeof offsets?.from === "number" && Number.isFinite(offsets.from) ? offsets.from : null
		const to = typeof offsets?.to === "number" && Number.isFinite(offsets.to) ? offsets.to : null
		if (from === null || to === null || from < 0 || to <= from) return []
		const startMs = baseOffsetMs + Math.min(Math.round(from), durationMs)
		const endMs = baseOffsetMs + Math.min(Math.round(to), durationMs)
		return endMs > startMs ? [{ startMs, endMs, text }] : []
	})
	const sourceTextCount = segments.filter(
		(segment) => typeof segment.text === "string" && segment.text.trim().length > 0,
	).length
	if (normalized.length === sourceTextCount && normalized.length) return normalized
	return [{ startMs: baseOffsetMs, endMs: baseOffsetMs + durationMs, text: fallbackText }]
}

async function transcriptCachePath(
	audioSha256: string,
	modelSha256: string,
	profile: AudioTranscriptionProfile,
): Promise<string> {
	const directory = join(edgeDir(), "audio-transcripts")
	await mkdir(directory, { recursive: true, mode: 0o700 })
	await chmod(directory, 0o700)
	const suffix = profile === "voice_note" ? "" : `-${profile}`
	return join(directory, `${audioSha256}-${modelSha256.slice(0, 16)}${suffix}.json`)
}

async function loadCachedTranscript(
	path: string,
	audioSha256: string,
	modelSha256: string,
	modelName: string,
	profile: AudioTranscriptionProfile,
): Promise<AudioTranscript | null> {
	try {
		const value: unknown = JSON.parse(await readFile(path, "utf8"))
		if (!isObject(value) || value.audioSha256 !== audioSha256 || value.modelSha256 !== modelSha256) return null
		if ((typeof value.transcriptionProfile === "string" ? value.transcriptionProfile : "voice_note") !== profile)
			return null
		const limits = audioTranscriptionLimits(profile)
		if (
			typeof value.transcript !== "string" ||
			value.transcript.length > limits.maxTranscriptChars ||
			typeof value.durationMs !== "number" ||
			!Number.isFinite(value.durationMs) ||
			value.durationMs <= 0 ||
			value.durationMs > (limits.maxDurationSeconds + 0.5) * 1000 ||
			value.transcriptionModel !== modelName ||
			(value.language !== null &&
				(typeof value.language !== "string" || !/^[a-z]{2,3}$/i.test(value.language))) ||
			(value.transcriptionStatus !== "complete" && value.transcriptionStatus !== "no_speech")
		) {
			return null
		}
		if ((value.transcriptionStatus === "complete") !== value.transcript.trim().length > 0) return null
		const segments =
			profile === "meeting" ? parseCachedSegments(value.segments, 0, value.durationMs + 1_000) : undefined
		if (profile === "meeting" && value.transcript && !segments?.length) return null
		return {
			transcript: value.transcript,
			language: typeof value.language === "string" ? value.language : null,
			durationMs: value.durationMs,
			transcriptionModel: value.transcriptionModel,
			transcriptionStatus: value.transcriptionStatus,
			...(segments ? { segments } : {}),
		}
	} catch {
		return null
	}
}

async function saveCachedTranscript(
	path: string,
	audioSha256: string,
	modelSha256: string,
	profile: AudioTranscriptionProfile,
	transcript: AudioTranscript,
): Promise<void> {
	const temporary = `${path}.${process.pid}.tmp`
	try {
		await writeFile(
			temporary,
			JSON.stringify({ version: 2, audioSha256, modelSha256, transcriptionProfile: profile, ...transcript }),
			{
				mode: 0o600,
			},
		)
		await rename(temporary, path)
	} finally {
		await rm(temporary, { force: true })
	}
}

async function prepareMeetingPartsDirectory(directory: string): Promise<void> {
	const parent = join(directory, "..")
	await mkdir(parent, { recursive: true, mode: 0o700 })
	const now = Date.now()
	for (const entry of await readdir(parent, { withFileTypes: true }).catch(() => [])) {
		if (!entry.isDirectory() || !entry.name.endsWith("-meeting.json.parts")) continue
		const candidate = join(parent, entry.name)
		const info = await stat(candidate).catch(() => null)
		if (info && now - info.mtimeMs > PARTIAL_TRANSCRIPT_RETENTION_MS) {
			await rm(candidate, { recursive: true, force: true })
		}
	}
	await mkdir(directory, { recursive: true, mode: 0o700 })
	await chmod(directory, 0o700)
}

async function loadMeetingPart(
	path: string,
	audioSha256: string,
	modelSha256: string,
	modelName: string,
	index: number,
	startMs: number,
	durationMs: number,
): Promise<AudioTranscript | null> {
	try {
		const value: unknown = JSON.parse(await readFile(path, "utf8"))
		if (
			!isObject(value) ||
			value.audioSha256 !== audioSha256 ||
			value.modelSha256 !== modelSha256 ||
			value.transcriptionModel !== modelName ||
			value.index !== index ||
			value.startMs !== startMs ||
			value.durationMs !== durationMs ||
			typeof value.transcript !== "string" ||
			value.transcript.length > MEETING_MAX_TRANSCRIPT_CHARS ||
			(value.language !== null &&
				(typeof value.language !== "string" || !/^[a-z]{2,3}$/i.test(value.language))) ||
			(value.transcriptionStatus !== "complete" && value.transcriptionStatus !== "no_speech") ||
			(value.transcriptionStatus === "complete") !== value.transcript.trim().length > 0
		) {
			return null
		}
		const segments = parseCachedSegments(value.segments, startMs, startMs + durationMs + 1_000)
		if (value.transcript && !segments?.length) return null
		return {
			transcript: value.transcript,
			language: typeof value.language === "string" ? value.language : null,
			durationMs,
			transcriptionModel: modelName,
			transcriptionStatus: value.transcriptionStatus,
			segments: segments ?? [],
		}
	} catch {
		return null
	}
}

async function saveMeetingPart(
	path: string,
	audioSha256: string,
	modelSha256: string,
	index: number,
	startMs: number,
	transcript: AudioTranscript,
): Promise<void> {
	const temporary = `${path}.${process.pid}.tmp`
	try {
		await writeFile(
			temporary,
			JSON.stringify({
				version: 1,
				audioSha256,
				modelSha256,
				index,
				startMs,
				...transcript,
			}),
			{ mode: 0o600 },
		)
		await rename(temporary, path)
	} finally {
		await rm(temporary, { force: true })
	}
}

function parseCachedSegments(
	value: unknown,
	minimumStartMs: number,
	maximumEndMs: number,
): AudioTranscriptSegment[] | null {
	if (!Array.isArray(value)) return null
	let previousEndMs = minimumStartMs
	const segments = value.flatMap((segment) => {
		if (!isObject(segment)) return []
		const startMs = segment.startMs
		const endMs = segment.endMs
		const text = segment.text
		if (
			typeof startMs !== "number" ||
			!Number.isFinite(startMs) ||
			typeof endMs !== "number" ||
			!Number.isFinite(endMs) ||
			startMs < previousEndMs ||
			endMs <= startMs ||
			endMs > maximumEndMs ||
			typeof text !== "string" ||
			!text.trim()
		) {
			return []
		}
		previousEndMs = Math.round(endMs)
		return [{ startMs: Math.round(startMs), endMs: previousEndMs, text: text.trim() }]
	})
	return segments.length === value.length ? segments : null
}

export function audioTranscriptionLimits(profile: AudioTranscriptionProfile): {
	maxAudioBytes: number
	maxDurationSeconds: number
	maxTranscriptChars: number
} {
	switch (profile) {
		case "meeting":
			return {
				maxAudioBytes: MEETING_MAX_AUDIO_BYTES,
				maxDurationSeconds: MEETING_MAX_DURATION_SECONDS,
				maxTranscriptChars: MEETING_MAX_TRANSCRIPT_CHARS,
			}
		case "voice_note":
			return {
				maxAudioBytes: VOICE_NOTE_MAX_AUDIO_BYTES,
				maxDurationSeconds: VOICE_NOTE_MAX_DURATION_SECONDS,
				maxTranscriptChars: VOICE_NOTE_MAX_TRANSCRIPT_CHARS,
			}
		default:
			throw new AudioTranscriptionError("invalid_transcription_profile")
	}
}

function mostFrequent(values: string[]): string | null {
	if (!values.length) return null
	const counts = new Map<string, number>()
	for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1)
	return values.reduce((best, value) => (counts.get(value)! > counts.get(best)! ? value : best))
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
