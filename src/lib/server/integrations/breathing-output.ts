import { acquireAudioOutput } from "./audio-routing"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { join } from "node:path"
import { appRoot } from "../core/app-root"
import { loadDeviceSettings } from "../core/settings"
import { currentUserId } from "../core/users"
import { audioOutputs, isAudioPlaybackActive } from "./audio-output"
export interface BreathingPreset {
	filename: string
	description: string
	displayName?: string
	durationSeconds?: number
}
import { onSpeechPlaybackChange } from "./audio-playback-events"

interface Playback {
	userId: string
	preset: BreathingPreset
	volume: number
	relativeVolume: number
	device: string
	selection: string[]
	isDefault: boolean
	child: ChildProcessWithoutNullStreams
	closed: Promise<void>
	timer?: ReturnType<typeof setInterval>
}

let active: Playback | null = null
let starting = false
let lastError: { userId: string; message: string } | null = null

function sendControl(command: { muted?: boolean; volume?: number; fadeOutMilliseconds?: number }): void {
	if (active && !active.child.stdin.destroyed) active.child.stdin.write(JSON.stringify(command) + "\n")
}

onSpeechPlaybackChange(async (playing) => {
	if (!active) return
	sendControl({ muted: playing })
	// Drain the player's 60 ms audio buffer before foreground playback starts.
	if (playing) await new Promise<void>((resolve) => setTimeout(resolve, 100))
})

export function applyBreathingVolume(volume: number): void {
	if (!Number.isFinite(volume) || volume < 0 || volume > 1) throw new Error("volume must be between 0 and 1")
	if (!active) return
	active.volume = volume * active.relativeVolume
	sendControl({ volume: active.volume })
}

export function canConfigureBreathing(): boolean {
	return !starting && (active?.userId === undefined || active.userId === currentUserId())
}

export function breathingSelection() {
	if (active?.userId !== currentUserId()) return null
	return {
		preset: active.preset,
		device: active.device,
		volume: active.volume,
		isDefault: active.isDefault,
		selection: active.selection,
	}
}

/** Server shutdown owns all physical playback, regardless of its requesting user. */
export async function shutdownBreathingOutput(): Promise<void> {
	await stopOwnedPlayback()
}

export function breathingStatus(): Record<string, unknown> {
	if (active?.userId === currentUserId())
		return {
			playing: true,
			preset: active.preset,
			volume: active.volume,
			device: active.device,
			pausedForSpeech: isAudioPlaybackActive(),
			inferenceRunning: false,
			source: active.isDefault ? "default" : "tool",
		}
	return { playing: false, error: lastError?.userId === currentUserId() ? lastError.message : null }
}

export function assertBreathingOutputAvailable(): void {
	if (starting) throw new Error("Breathing playback is changing; wait for the active request")
	if (active && active.userId !== currentUserId())
		throw new Error("Clara's breathing output is in use by another user")
}

export async function stopBreathing(fadeMs = 0): Promise<void> {
	assertBreathingOutputAvailable()
	if (active && fadeMs > 0) {
		const playback = active
		sendControl({ fadeOutMilliseconds: fadeMs })
		let timeout: ReturnType<typeof setTimeout> | undefined
		try {
			await Promise.race([
				playback.closed,
				new Promise<void>((resolve) => {
					timeout = setTimeout(resolve, fadeMs + 500)
				}),
			])
		} finally {
			clearTimeout(timeout)
		}
		if (active !== playback) return
	}
	await stopOwnedPlayback()
}

async function stopOwnedPlayback(): Promise<void> {
	if (!active) return
	const playback = active
	playback.child.kill("SIGTERM")
	const kill = setTimeout(() => playback.child.kill("SIGKILL"), 3000)
	try {
		await playback.closed
	} finally {
		clearTimeout(kill)
	}
}

/** A background stream; deliberately does not reserve the speech/microphone playback gate. */
export async function startBreathing(
	preset: BreathingPreset,
	path: string,
	volume: number,
	signal?: AbortSignal,
	isDefault = false,
	sequence = false,
	fadeInMs = 0,
): Promise<void> {
	signal?.throwIfAborted()
	if (!Number.isFinite(volume) || volume < 0 || volume > 1) throw new Error("volume must be between 0 and 1")
	assertBreathingOutputAvailable()
	const devices = loadDeviceSettings().audioOutputDevices ?? []
	const { outputs } = await audioOutputs()
	// Recheck after asynchronous device enumeration. Two users must not replace each other's stream.
	assertBreathingOutputAvailable()
	starting = true
	let releaseOutput: (() => Promise<void>) | undefined
	try {
		const sink = await acquireAudioOutput(devices, outputs)
		releaseOutput = sink.release
		await stopOwnedPlayback()
		signal?.throwIfAborted()
		const gain = (loadDeviceSettings().breathingVolume ?? 0.25) * volume
		const child = spawn(
			"python3",
			[
				join(appRoot(), "scripts", "clara-breathing-player.py"),
				sequence ? "--sequence" : "--file",
				path,
				"--device",
				sink.id,
				"--volume",
				String(gain),
				"--user",
				currentUserId(),
				"--fade-in-ms",
				String(fadeInMs),
			],
			{ stdio: "pipe" },
		)
		let finish!: () => void
		const playback: Playback = {
			userId: currentUserId(),
			preset,
			volume: gain,
			relativeVolume: volume,
			device: sink.id,
			selection: [...devices],
			isDefault,
			child,
			closed: new Promise<void>((resolve) => {
				finish = resolve
			}),
		}
		active = playback
		lastError = null
		let stderr = ""
		child.stderr.on("data", (chunk: Buffer) => {
			stderr = (stderr + chunk.toString()).slice(-4000)
		})
		child.stdin.on("error", () => {
			/* Process termination closes its control pipe. */
		})
		let released = false
		const release = () => {
			if (released) return
			released = true
			if (playback.timer) clearInterval(playback.timer)
			if (active === playback) active = null
			void sink
				.release()
				.catch(() => undefined)
				.finally(finish)
		}
		child.once("close", (code, childSignal) => {
			if (code !== 0 && childSignal !== "SIGTERM" && childSignal !== "SIGKILL")
				lastError = { userId: playback.userId, message: stderr.trim() || `Breathing player exited (${code})` }
			release()
		})
		child.once("error", (error) => {
			lastError = { userId: playback.userId, message: error.message }
			release()
		})
		let muted: boolean | undefined
		const update = () => {
			const next = isAudioPlaybackActive()
			if (next === muted || child.stdin.destroyed) return
			muted = next
			child.stdin.write(JSON.stringify({ muted }) + "\n")
		}
		update()
		playback.timer = setInterval(update, 20)
		playback.timer.unref()
		try {
			await new Promise<void>((resolve, reject) => {
				let output = ""
				const timer = setTimeout(() => done(new Error("Breathing player did not confirm startup")), 30000)
				const abort = () => done(new Error("Breathing start cancelled"))
				const exited = () => done(new Error(stderr.trim() || "Breathing player failed to start"))
				const failed = (error: Error) => done(error)
				const data = (chunk: Buffer) => {
					output += chunk.toString()
					if (output.includes('{"ready": true}')) done()
				}
				const done = (error?: Error) => {
					clearTimeout(timer)
					signal?.removeEventListener("abort", abort)
					child.off("close", exited).off("error", failed)
					child.stdout.off("data", data)
					if (error) reject(error)
					else resolve()
				}
				child.stdout.on("data", data)
				child.once("close", exited).once("error", failed)
				signal?.addEventListener("abort", abort, { once: true })
				if (signal?.aborted) abort()
			})
		} catch (error) {
			child.kill("SIGKILL")
			await playback.closed
			throw error
		}
	} catch (error) {
		await releaseOutput?.()
		throw error
	} finally {
		starting = false
	}
}
