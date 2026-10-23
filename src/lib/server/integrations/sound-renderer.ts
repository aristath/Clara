import { execFile } from "node:child_process"
import { randomInt } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { resolveSoundSequence, type SoundCatalog, type SoundTimelineStep } from "@clara/shared"
import { loadSoundCatalog, soundRecordingPath } from "./sound-library"
import { playAudioFile } from "./audio-output"
import { startSoundLoop, restoreDefaultBreathing } from "./breathing"
import { soundLoopDuration } from "./sound-duration"
import { currentUserId } from "../core/users"
import { error } from "../http-kit"

const exec = promisify(execFile)
const RATE = 48000
// Match the host player's existing three-minute foreground playback window.
const MAX_SAMPLES = RATE * 180
let activePerformance: {
	userId: string
	playbackId?: string
	controller: AbortController
	done: Promise<void>
} | null = null

export async function renderSoundSequence(
	sequence: string,
	options: { catalog?: SoundCatalog; includeDisabled?: boolean; signal?: AbortSignal } = {},
): Promise<{ audio: Buffer; durationSeconds: number; steps: SoundTimelineStep[] }> {
	options.signal?.throwIfAborted()
	const catalog = options.catalog ?? (await loadSoundCatalog())
	const plan = resolveSoundSequence(sequence, catalog, {
		includeDisabled: options.includeDisabled,
		choose: (count) => randomInt(count),
	})
	const decoded = new Map<string, Buffer>()
	const chunks: Buffer[] = []
	const steps: SoundTimelineStep[] = []
	let samples = 0
	for (const step of plan) {
		options.signal?.throwIfAborted()
		let pcm: Buffer
		if (step.type === "pause") {
			const count = Math.round((step.milliseconds * RATE) / 1000)
			if (samples + count > MAX_SAMPLES)
				throw new Error("A sound performance can last up to three minutes. Use Repeat for continuous playback.")
			pcm = Buffer.alloc(count * 2)
		} else {
			const id = step.recording.id
			const cached = decoded.get(id)
			if (cached) pcm = cached
			else {
				const path = await soundRecordingPath(id)
				const result = await exec(
					"ffmpeg",
					[
						"-nostdin",
						"-v",
						"error",
						"-xerror",
						"-i",
						path,
						"-map",
						"0:a:0",
						"-ac",
						"1",
						"-ar",
						String(RATE),
						"-f",
						"s16le",
						"pipe:1",
					],
					{ encoding: "buffer", maxBuffer: MAX_SAMPLES * 2, signal: options.signal },
				)
				pcm = result.stdout
				if (!pcm.length || pcm.length % 2) throw new Error(`Invalid recording: ${id}`)
				decoded.set(id, pcm)
			}
			if (samples + pcm.length / 2 > MAX_SAMPLES)
				throw new Error("A sound performance can last up to three minutes. Use Repeat for continuous playback.")
		}
		const startSeconds = samples / RATE
		samples += pcm.length / 2
		steps.push({
			type: step.type,
			name: step.type === "sound" ? step.name : `pause-${step.milliseconds}ms`,
			startSeconds,
			endSeconds: samples / RATE,
			...(step.type === "sound" ? { recordingId: step.recording.id } : {}),
		})
		chunks.push(pcm)
	}
	const header = Buffer.alloc(44)
	header.write("RIFF", 0)
	header.writeUInt32LE(36 + samples * 2, 4)
	header.write("WAVEfmt ", 8)
	header.writeUInt32LE(16, 16)
	header.writeUInt16LE(1, 20)
	header.writeUInt16LE(1, 22)
	header.writeUInt32LE(RATE, 24)
	header.writeUInt32LE(RATE * 2, 28)
	header.writeUInt16LE(2, 32)
	header.writeUInt16LE(16, 34)
	header.write("data", 36)
	header.writeUInt32LE(samples * 2, 40)
	return { audio: Buffer.concat([header, ...chunks]), durationSeconds: samples / RATE, steps }
}

export async function playSoundSequence(
	sequence: string,
	signal?: AbortSignal,
	options: {
		includeDisabled?: boolean
		catalog?: SoundCatalog
		duration?: string
		playbackId?: string
		messageId?: number
	} = {},
): Promise<
	| { durationSeconds: number; steps: SoundTimelineStep[]; looping?: false }
	| { looping: true; name: string; durationSeconds: number }
> {
	signal?.throwIfAborted()
	const durationMs = soundLoopDuration(options.duration)
	if (activePerformance) error(409, "A sound performance is already in progress. Stop it before starting another.")
	let finish!: () => void
	const done = new Promise<void>((resolve) => {
		finish = resolve
	})
	const run = { userId: currentUserId(), playbackId: options.playbackId, controller: new AbortController(), done }
	activePerformance = run
	const playbackSignal = signal ? AbortSignal.any([signal, run.controller.signal]) : run.controller.signal
	let directory: string | undefined
	try {
		const catalog = options.catalog ?? (await loadSoundCatalog())
		const loop = catalog.presets.find(
			(preset) =>
				preset.name === sequence.trim() && preset.loop && (options.includeDisabled === true || preset.enabled),
		)
		if (loop) {
			await startSoundLoop(
				loop.name,
				catalog,
				playbackSignal,
				options.includeDisabled,
				durationMs,
				options.playbackId,
				options.messageId,
			)
			return { looping: true, name: loop.name, durationSeconds: durationMs / 1000 }
		}
		const rendered = await renderSoundSequence(sequence, { ...options, catalog, signal: playbackSignal })
		playbackSignal.throwIfAborted()
		directory = await mkdtemp(join(tmpdir(), "clara-sfx-"))
		const path = join(directory, "performance.wav")
		await writeFile(path, rendered.audio)
		await playAudioFile(path, playbackSignal)
		return { durationSeconds: rendered.durationSeconds, steps: rendered.steps }
	} finally {
		try {
			if (directory) await rm(directory, { recursive: true, force: true })
		} finally {
			if (activePerformance === run) activePerformance = null
			finish()
		}
	}
}

export async function stopSoundPlayback(playbackId?: string): Promise<void> {
	if (
		activePerformance?.userId === currentUserId() &&
		(playbackId === undefined || activePerformance.playbackId === playbackId)
	) {
		const run = activePerformance
		run.controller.abort()
		await run.done
	}
	await restoreDefaultBreathing(playbackId)
}

export async function shutdownSoundPlayback(): Promise<void> {
	const run = activePerformance
	if (!run) return
	run.controller.abort()
	await run.done
}
