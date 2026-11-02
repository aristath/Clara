import { type SoundCatalog, type SoundTimelineStep } from "@clara/shared"
import { loadSoundCatalog } from "./sound-library"
import { playAudioFile } from "./audio-output"
import { startSoundLoop, restoreDefaultBreathing } from "./breathing"
import { soundLoopDuration } from "./sound-duration"
import { currentUserId } from "../core/users"
import { error } from "../http-kit"
import { soundPreparation, withSoundFile, soundCall } from "./sounds-engine"

let activePerformance: {
	userId: string
	playbackId?: string
	controller: AbortController
	done: Promise<void>
} | null = null

export function validateSoundPlayback(sequence: string, catalog: SoundCatalog, duration?: unknown): void {
	soundCall("validate-playback", { sequence, catalog, ...(duration === undefined ? {} : { value: duration }) })
}

export async function renderSoundSequence(
	sequence: string,
	options: { catalog?: SoundCatalog; includeDisabled?: boolean; signal?: AbortSignal } = {},
): Promise<{ audio: Buffer; durationSeconds: number; steps: SoundTimelineStep[] }> {
	const value = await soundPreparation<{ audioBase64: string; durationSeconds: number; steps: SoundTimelineStep[] }>(
		"render",
		{
			sequence,
			...(options.catalog === undefined ? {} : { catalog: options.catalog }),
			includeDisabled: options.includeDisabled,
		},
		options.signal,
	)
	return {
		audio: Buffer.from(value.audioBase64, "base64"),
		durationSeconds: value.durationSeconds,
		steps: value.steps,
	}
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
		return await withSoundFile(sequence, catalog, options.includeDisabled, playbackSignal, (path) =>
			playAudioFile(path, playbackSignal),
		)
	} finally {
		if (activePerformance === run) activePerformance = null
		finish()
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
