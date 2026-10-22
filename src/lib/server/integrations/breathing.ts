import type { SoundCatalog } from "@clara/shared"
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
import { getDefaultBreathingPreset, prepareSoundLoop } from "./sound-breathing"

let configuring = Promise.resolve()
let shuttingDown = false
let override: { userId: string; name: string } | null = null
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
	}
}

export function configureDefaultBreathing(resetStopped = false): Promise<void> {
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
				(!settings.audioOutputDevice || selected.device === settings.audioOutputDevice)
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
				await startBreathing(saved.preset, saved.path, 1, undefined, true, saved.sequence)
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
): Promise<void> {
	const userId = currentUserId()
	return serialize(() =>
		runWithUserContext(userId, async () => {
			signal?.throwIfAborted()
			if (shuttingDown) throw new Error("Clara's audio is shutting down")
			assertBreathingOutputAvailable()
			if (isAudioPlaybackActive()) throw new Error("Wait for foreground audio to finish before starting a loop")
			const prepared = await prepareSoundLoop(name, catalog, includeDisabled)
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
			override = { userId, name }
		}),
	)
}

/** Temporary loops are replaced by foreground sound/speech; their completion restores the saved default. */
onSpeechPlaybackChange(async (playing) => {
	if (playing && override) {
		const owner = override.userId
		override = null
		fallbackOwner = owner
		await serialize(() => runWithUserContext(owner, () => stopBreathing()))
	} else if (!playing && fallbackOwner) {
		const owner = fallbackOwner
		fallbackOwner = null
		await runWithUserContext(owner, () => configureDefaultBreathing())
	}
})

export async function restoreDefaultBreathing(): Promise<void> {
	const owner = currentUserId()
	if (override?.userId !== owner) return
	await serialize(() =>
		runWithUserContext(owner, async () => {
			if (override?.userId !== owner) return
			if (override) {
				override = null
				await stopBreathing()
			}
			stopped.delete(owner)
		}),
	)
	await configureDefaultBreathing()
}
export async function endBreathing(): Promise<void> {
	const owner = currentUserId()
	await serialize(() =>
		runWithUserContext(owner, async () => {
			assertBreathingOutputAvailable()
			stopped.add(owner)
			if (override?.userId === owner) override = null
			await stopBreathing()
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
	override = null
	fallbackOwner = null
	await configuring
	await shutdownBreathingOutput()
}
