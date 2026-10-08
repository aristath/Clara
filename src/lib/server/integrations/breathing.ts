import { currentUserId } from "../core/users"
import { assertBreathingOutputAvailable, breathingStatus, startBreathing, stopBreathing } from "./breathing-output"
import { getBreathingPreset } from "./breathing-presets"

let pending: { userId: string; controller: AbortController; done: Promise<void> } | null = null

export function currentBreathingStatus(): Record<string, unknown> {
	return { ...breathingStatus(), generating: pending?.userId === currentUserId() }
}

export async function setBreathing(description: string, cycles: number, volume: number, signal?: AbortSignal) {
	signal?.throwIfAborted()
	assertBreathingOutputAvailable()
	if (pending) throw new Error("Another breathing request is pending; wait for it to finish")
	if (!Number.isFinite(volume) || volume < 0 || volume > 1) throw new Error("volume must be between 0 and 1")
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
		const result = await getBreathingPreset(description, cycles, combined)
		combined.throwIfAborted()
		try {
			await startBreathing(result.preset, result.path, volume, combined)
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

export async function endBreathing(): Promise<void> {
	if (pending?.userId === currentUserId()) {
		const request = pending
		request.controller.abort()
		await request.done
	}
	await stopBreathing()
}
