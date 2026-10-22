import { currentUserId, runWithUserContext } from "../core/users"
import { loadSettings } from "../core/settings"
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
import { getBreathingPreset } from "./breathing-presets"
import { getDefaultBreathingPreset } from "./sound-breathing"

interface PlaybackRequest {
	userId: string
	controller: AbortController
	done: Promise<void>
}
export const BREATHING_VARIATION_MS = 120_000
let pending: PlaybackRequest | null = null
let defaultPending: PlaybackRequest | null = null
let variation: { userId: string; expiresAt: number; expired: boolean; timer: ReturnType<typeof setTimeout> } | null =
	null

function clearVariation(): void {
	if (variation) clearTimeout(variation.timer)
	variation = null
}

function variationExpired(userId: string): boolean {
	return variation?.userId === userId && (variation.expired || Date.now() >= variation.expiresAt)
}

function startVariationTimer(): void {
	clearVariation()
	const userId = currentUserId()
	const expiresAt = Date.now() + BREATHING_VARIATION_MS
	const timer = setTimeout(() => {
		if (variation?.timer !== timer) return
		variation.expired = true
		void runWithUserContext(userId, () => configureDefaultBreathing()).catch((error: unknown) => {
			console.error("Failed to restore default breathing:", error)
		})
	}, BREATHING_VARIATION_MS)
	timer.unref()
	variation = { userId, expiresAt, expired: false, timer }
}
const stopped = new Set<string>()
const defaultErrors = new Map<string, string>()
let configuring = Promise.resolve()
let shuttingDown = false

export function currentBreathingStatus(): Record<string, unknown> {
	return {
		...breathingStatus(),
		generating: pending?.userId === currentUserId(),
		defaultError: defaultErrors.get(currentUserId()) ?? null,
		variationExpiresAt: variation?.userId === currentUserId() ? variation.expiresAt : null,
	}
}

export async function setBreathing(
	description: string,
	cycles: number,
	volume: number,
	signal?: AbortSignal,
	origin?: { jobId?: string; sessionId?: string },
) {
	signal?.throwIfAborted()
	if (shuttingDown) throw new Error("Clara's audio is shutting down")
	assertBreathingOutputAvailable()
	if (pending || defaultPending) throw new Error("Another breathing request is pending; wait for it to finish")
	if (!Number.isFinite(volume) || volume < 0 || volume > 1) throw new Error("volume must be between 0 and 1")
	stopped.delete(currentUserId())
	const controller = new AbortController()
	const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
	let finish!: () => void
	const request = {
		userId: currentUserId(),
		controller,
		done: new Promise<void>((resolve) => {
			finish = resolve
		}),
	}
	pending = request
	try {
		const result = await getBreathingPreset(description, cycles, combined, origin)
		combined.throwIfAborted()
		try {
			await configuring
			combined.throwIfAborted()
			await startBreathing(result.preset, result.path, volume, combined)
			startVariationTimer()
		} catch (error) {
			combined.throwIfAborted()
			return { ...result, playing: false, playbackError: error instanceof Error ? error.message : String(error) }
		}
		return { ...result, playing: true, playbackError: null }
	} finally {
		if (pending === request) pending = null
		finish()
	}
}

/** Reconcile idle playback from saved audio only. Serialized across concurrent settings saves. */
export function configureDefaultBreathing(resetStopped = false): Promise<void> {
	const userId = currentUserId()
	if (resetStopped) stopped.delete(userId)
	const work = configuring
		.then(() =>
			runWithUserContext(userId, async () => {
				if (shuttingDown) return
				const settings = await loadSettings()
				if (variationExpired(userId)) stopped.delete(userId)
				if (
					shuttingDown ||
					defaultPending ||
					(pending && !variationExpired(userId)) ||
					!canConfigureBreathing()
				)
					return
				const selected = breathingSelection()
				if (selected?.isDefault) applyBreathingVolume(settings.breathingVolume ?? 0.25)
				const filename = settings.defaultBreathingPreset ?? ""
				defaultErrors.delete(userId)
				// A variation owns playback only until its two-minute deadline.
				if (selected && !selected.isDefault && !variationExpired(userId)) return
				if (selected && !selected.isDefault) await stopBreathing()
				if (!filename) {
					if (selected?.isDefault) await stopBreathing()
					if (variationExpired(userId)) clearVariation()
					return
				}
				if (stopped.has(userId)) return
				if (
					selected?.isDefault &&
					selected.preset.filename === filename &&
					(!settings.audioOutputDevice || selected.device === settings.audioOutputDevice)
				)
					return
				const saved = await getDefaultBreathingPreset(filename)
				if (
					shuttingDown ||
					defaultPending ||
					(pending && !variationExpired(userId)) ||
					stopped.has(userId) ||
					!canConfigureBreathing()
				)
					return
				if (breathingSelection() && !breathingSelection()?.isDefault && !variationExpired(userId)) return
				// Reserve playback so stop or an explicit tool request cannot race startup.
				const controller = new AbortController()
				let finish!: () => void
				const request = {
					userId,
					controller,
					done: new Promise<void>((resolve) => {
						finish = resolve
					}),
				}
				defaultPending = request
				try {
					await startBreathing(saved.preset, saved.path, 1, controller.signal, true)
					if (variationExpired(userId)) clearVariation()
				} finally {
					if (defaultPending === request) defaultPending = null
					finish()
				}
			}),
		)
		.catch((error: unknown) => {
			defaultErrors.set(userId, error instanceof Error ? error.message : String(error))
			throw error
		})
	configuring = work.catch(() => {
		/* Keep later settings changes available after a failed startup. */
	})
	return work
}

export async function shutdownBreathing(): Promise<void> {
	shuttingDown = true
	clearVariation()
	const requests = [pending, defaultPending].filter((request): request is PlaybackRequest => request !== null)
	for (const request of requests) request.controller.abort()
	await Promise.all(requests.map((request) => request.done))
	await configuring
	await shutdownBreathingOutput()
}

/** Rebuild an active sample-based default after its labels or sequence change. */
export async function refreshDefaultSoundBreathing(): Promise<void> {
	const selected = breathingSelection()
	if (!selected?.isDefault || !selected.preset.filename.startsWith("sfx:")) return
	await stopBreathing()
	await configureDefaultBreathing()
}

export async function endBreathing(temporary = false): Promise<void> {
	const userId = currentUserId()
	stopped.add(userId)
	if (variation?.userId === userId) clearVariation()
	const requests = [pending, defaultPending].filter(
		(request): request is PlaybackRequest => request?.userId === userId,
	)
	for (const request of requests) request.controller.abort()
	await Promise.all(requests.map((request) => request.done))
	await stopBreathing()
	if (temporary && !shuttingDown) startVariationTimer()
}
