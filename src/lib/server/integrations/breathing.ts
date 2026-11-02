import type { SoundCatalog } from "@clara/shared"
import { randomUUID } from "node:crypto"
import { currentUserId, runWithUserContext } from "../core/users"
import { loadSettings } from "../core/settings"
import { onSpeechPlaybackChange } from "./audio-playback-events"
import { isAudioPlaybackActive } from "./audio-output"
import {
	assertBreathingOutputAvailable,
	breathingStatus,
	breathingSelection,
	canConfigureBreathing,
	startBreathing,
	stopBreathing,
	shutdownBreathingOutput,
	applyBreathingVolume,
} from "./breathing-output"
import { soundLoopDuration } from "./sound-duration"
import { getDefaultBreathingPreset, prepareSoundLoop } from "./sound-breathing"

let configuring = Promise.resolve()
let shuttingDown = false
interface TemporaryLoop {
	playbackId: string
	userId: string
	name: string
	expiresAt: number
	messageId?: number
	done: Promise<void>
	finish: () => void
	timer?: ReturnType<typeof setTimeout>
}
let override: TemporaryLoop | null = null
function clearOverride(): TemporaryLoop | null {
	const loop = override
	if (loop?.timer) clearTimeout(loop.timer)
	override = null
	return loop
}

/** The next SFX in this reply waits for its preceding breathing loop to actually end. */
export async function waitForResponseSoundLoop(messageId: number | undefined, signal?: AbortSignal): Promise<void> {
	signal?.throwIfAborted()
	const loop = override ?? interruptedLoop
	if (messageId === undefined || loop?.messageId !== messageId || loop.userId !== currentUserId()) return
	let abort!: () => void
	const cancelled = new Promise<never>((_resolve, reject) => {
		abort = () => {
			const reason: unknown = signal?.reason
			reject(reason instanceof Error ? reason : new DOMException("Aborted", "AbortError"))
		}
		signal?.addEventListener("abort", abort, { once: true })
	})
	try {
		await Promise.race([loop.done, cancelled])
		signal?.throwIfAborted()
	} finally {
		signal?.removeEventListener("abort", abort)
	}
}
let interruptedLoop: TemporaryLoop | null = null
let fallbackOwner: string | null = null
const stopped = new Set<string>()
const defaultErrors = new Map<string, string>()
function serialize(work: () => Promise<void>): Promise<void> {
	const next = configuring.then(work)
	configuring = next.catch(() => undefined)
	return next
}
export function currentBreathingStatus(): Record<string, unknown> {
	return {
		...breathingStatus(),
		defaultError: defaultErrors.get(currentUserId()) ?? null,
		loop: override?.userId === currentUserId() ? override.name : null,
		playbackId: override?.userId === currentUserId() ? override.playbackId : null,
		expiresAt: override?.userId === currentUserId() ? override.expiresAt : null,
	}
}

export function configureDefaultBreathing(resetStopped = false, fadeInMs = 0): Promise<void> {
	const userId = currentUserId()
	if (resetStopped) stopped.delete(userId)
	return serialize(() =>
		runWithUserContext(userId, async () => {
			if (shuttingDown || stopped.has(userId) || override || !canConfigureBreathing()) return
			const settings = await loadSettings()
			const selected = breathingSelection()
			applyBreathingVolume(settings.breathingVolume ?? 0.25)
			const filename = settings.defaultBreathingPreset ?? ""
			if (!filename) {
				defaultErrors.delete(userId)
				if (selected) await stopBreathing()
				return
			}
			if (
				selected?.isDefault &&
				selected.preset.filename === filename &&
				JSON.stringify(selected.selection) === JSON.stringify(settings.audioOutputDevices ?? [])
			)
				return
			if (isAudioPlaybackActive()) {
				fallbackOwner = userId
				return
			}
			try {
				const saved = await getDefaultBreathingPreset(filename)
				if (shuttingDown || stopped.has(userId) || override) return
				if (isAudioPlaybackActive()) {
					fallbackOwner = userId
					return
				}
				await startBreathing(saved.preset, saved.path, 1, undefined, true, saved.sequence, fadeInMs)
				defaultErrors.delete(userId)
			} catch (error) {
				defaultErrors.set(userId, error instanceof Error ? error.message : String(error))
				throw error
			}
		}),
	)
}

export function startSoundLoop(
	name: string,
	catalog: SoundCatalog,
	signal?: AbortSignal,
	includeDisabled = false,
	durationMs = soundLoopDuration(),
	playbackId: string = randomUUID(),
	messageId?: number,
): Promise<void> {
	if (!Number.isSafeInteger(durationMs) || durationMs <= 0 || durationMs > 2_147_483_647)
		throw new Error("Invalid temporary breathing duration")
	const userId = currentUserId()
	return serialize(() =>
		runWithUserContext(userId, async () => {
			signal?.throwIfAborted()
			if (shuttingDown) throw new Error("Clara's audio is shutting down")
			assertBreathingOutputAvailable()
			if (isAudioPlaybackActive()) throw new Error("Wait for foreground audio to finish before starting a loop")
			const prepared = await prepareSoundLoop(name, catalog, includeDisabled, signal)
			signal?.throwIfAborted()
			if (shuttingDown || isAudioPlaybackActive())
				throw new Error("Audio playback changed while preparing the loop")
			await startBreathing(prepared.preset, prepared.path, 1, signal, false, true)
			if (shuttingDown || isAudioPlaybackActive()) {
				await stopBreathing()
				fallbackOwner = userId
				throw new Error("Foreground audio replaced the loop during startup")
			}
			stopped.delete(userId)
			clearOverride()?.finish()
			let finish!: () => void
			const done = new Promise<void>((resolve) => {
				finish = resolve
			})
			const loop: TemporaryLoop = {
				userId,
				name,
				playbackId,
				messageId,
				done,
				finish,
				expiresAt: Date.now() + durationMs,
			}
			override = loop
			loop.timer = setTimeout(() => {
				void runWithUserContext(userId, () => restoreLoop(loop, 300)).catch((error: unknown) => {
					defaultErrors.set(userId, error instanceof Error ? error.message : String(error))
				})
			}, durationMs)
			loop.timer.unref()
		}),
	)
}

/** Temporary loops are replaced by foreground sound/speech; their completion restores the saved default. */
onSpeechPlaybackChange(async (playing) => {
	if (playing && override) {
		const loop = clearOverride()!
		interruptedLoop = loop
		const owner = loop.userId
		fallbackOwner = owner
		await serialize(() => runWithUserContext(owner, () => stopBreathing()))
	} else if (!playing) {
		const loop = interruptedLoop
		interruptedLoop = null
		try {
			if (fallbackOwner) {
				const owner = fallbackOwner
				fallbackOwner = null
				await runWithUserContext(owner, () => configureDefaultBreathing())
			}
		} finally {
			loop?.finish()
		}
	}
})

async function restoreLoop(loop: TemporaryLoop, fadeMs = 0): Promise<void> {
	let restored = false
	await serialize(() =>
		runWithUserContext(loop.userId, async () => {
			// An expired or cancelled timer must never stop a replacement loop.
			if (override !== loop) return
			clearOverride()
			try {
				await stopBreathing(fadeMs)
			} finally {
				loop.finish()
			}
			stopped.delete(loop.userId)
			restored = true
		}),
	)
	if (restored) await runWithUserContext(loop.userId, () => configureDefaultBreathing(false, fadeMs))
}
export async function restoreDefaultBreathing(playbackId?: string): Promise<void> {
	if (override?.userId === currentUserId() && (playbackId === undefined || override.playbackId === playbackId))
		await restoreLoop(override)
}
export async function endBreathing(): Promise<void> {
	const owner = currentUserId()
	await serialize(() =>
		runWithUserContext(owner, async () => {
			assertBreathingOutputAvailable()
			stopped.add(owner)
			const loop = override?.userId === owner ? clearOverride() : null
			try {
				await stopBreathing()
			} finally {
				loop?.finish()
			}
		}),
	)
}
export async function refreshDefaultSoundBreathing(): Promise<void> {
	const selected = breathingSelection()
	if (!selected?.isDefault || !selected.preset.filename.startsWith("sfx:")) return
	await serialize(() => stopBreathing())
	await configureDefaultBreathing()
}
export async function shutdownBreathing(): Promise<void> {
	shuttingDown = true
	const loop = clearOverride()
	const interrupted = interruptedLoop
	interruptedLoop = null
	fallbackOwner = null
	try {
		await configuring
		await shutdownBreathingOutput()
	} finally {
		loop?.finish()
		interrupted?.finish()
	}
}
