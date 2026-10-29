import { acquireAudioOutput, combinedOutputPrefix } from "./audio-routing"
import { execFile, type ChildProcess } from "node:child_process"
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { getAsset, getAssetPath } from "../chat/assets"
import { loadDeviceSettings } from "../core/settings"
import { currentUserId } from "../core/users"
import { error } from "../http-kit"
import { notifySpeechPlayback } from "./audio-playback-events"
import { SPEECH_RECIPE_MIME } from "@clara/shared/speech"

const exec = promisify(execFile)
interface SpeechPlayback {
	userId: string
	controller: AbortController
	pid?: number
	done: Promise<void>
	finish: () => void
}
let active: SpeechPlayback | null = null
let shuttingDown = false

export function isAudioPlaybackActive(): boolean {
	return active !== null
}

export interface AudioOutput {
	id: string
	label: string
	isDefault: boolean
	available: boolean
}

export async function audioOutputs(): Promise<{ outputs: AudioOutput[]; warning?: string }> {
	try {
		const { stdout } = await exec("pactl", ["--format=json", "list", "sinks"], {
			timeout: 5000,
			maxBuffer: 1024 * 1024,
		})
		const { stdout: defaultName } = await exec("pactl", ["get-default-sink"], { timeout: 5000 })
		const sinks = JSON.parse(stdout) as {
			name: string
			description: string
			active_port?: string
			ports?: { name: string; availability: string }[]
		}[]
		return {
			warning: (loadDeviceSettings().audioOutputDevices ?? []).some(
				(id) =>
					!sinks.some(
						(sink) =>
							sink.name === id &&
							sink.ports?.find((port) => port.name === sink.active_port)?.availability !==
								"not available",
					),
			)
				? "Some selected speakers are disconnected or unavailable."
				: "",
			outputs: sinks
				.filter((sink) => !sink.name.startsWith(combinedOutputPrefix))
				.map((sink) => ({
					id: sink.name,
					label: sink.description || sink.name,
					isDefault: sink.name === defaultName.trim(),
					available:
						sink.ports?.find((port) => port.name === sink.active_port)?.availability !== "not available",
				})),
		}
	} catch {
		error(503, "Clara's audio outputs are unavailable. Check the host audio service and pactl installation.")
	}
}

async function playFile(
	path: string,
	devices: string[],
	signal?: AbortSignal,
	stream?: AsyncIterable<Uint8Array> | ((signal: AbortSignal) => AsyncIterable<Uint8Array>),
): Promise<void> {
	signal?.throwIfAborted()
	if (shuttingDown) error(503, "Clara is shutting down")
	if (active) error(409, "Clara is already playing audio. Stop it before playing another clip.")
	let finish!: () => void
	const done = new Promise<void>((resolve) => {
		finish = resolve
	})
	const playback: SpeechPlayback = { userId: currentUserId(), controller: new AbortController(), done, finish }
	const playbackSignal = signal ? AbortSignal.any([signal, playback.controller.signal]) : playback.controller.signal
	const streamController = new AbortController()
	let releaseOutput: (() => Promise<void>) | undefined
	active = playback
	try {
		await notifySpeechPlayback(true)
		playbackSignal.throwIfAborted()
		const { outputs } = await audioOutputs()
		playbackSignal.throwIfAborted()
		const sink = await acquireAudioOutput(devices, outputs)
		releaseOutput = sink.release
		const playing = exec(
			stream ? "pacat" : "paplay",
			[
				`--device=${sink.id}`,
				"--client-name=Clara",
				"--stream-name=Clara speech",
				`--property=clara.user.id=${playback.userId}`,
				`--volume=${Math.round((loadDeviceSettings().speechVolume ?? 1) * 65536)}`,
				"--property=node.dont-fallback=true",
				"--property=node.dont-reconnect=true",
				...(stream
					? ["--playback", "--raw", "--format=s16le", "--rate=24000", "--channels=1", "--latency-msec=250"]
					: [path]),
			],
			{
				timeout: stream ? 900_000 : 180_000,
				maxBuffer: 64 * 1024,
				signal: playbackSignal,
			},
		) as ReturnType<typeof exec> & { child?: ChildProcess }
		const child = playing.child
		playback.pid = child?.pid
		let force: ReturnType<typeof setTimeout> | undefined
		const closed = child
			? new Promise<void>((resolve) => {
					child.once("close", () => {
						clearTimeout(force)
						resolve()
					})
				})
			: Promise.resolve()
		try {
			if (stream) {
				if (!child?.stdin) throw new Error("Streaming player has no input")
				const streamSignal = AbortSignal.any([playbackSignal, streamController.signal])
				await Promise.all([
					playing,
					pipeline(
						Readable.from(typeof stream === "function" ? stream(streamSignal) : stream, {
							objectMode: false,
							highWaterMark: 16384,
						}),
						child.stdin,
						{
							signal: playbackSignal,
						},
					),
				])
			} else await playing
		} finally {
			// Closing playback also cancels its generation, including a blocked prebuffer.
			streamController.abort()
			// execFile rejects immediately on abort, before the OS child closes.
			// Keep the speech reservation and breathing pause until it has exited.
			if (child?.exitCode === null && child.signalCode === null) {
				if (!child.killed) child.kill("SIGTERM")
				force = setTimeout(() => child.kill("SIGKILL"), 2_000)
			}
			await closed
			clearTimeout(force)
		}
	} catch (err) {
		if (playback.controller.signal.aborted) throw new Error("Playback stopped", { cause: err })
		throw err
	} finally {
		try {
			if (active === playback) {
				active = null
				await notifySpeechPlayback(false)
			}
		} finally {
			try {
				await releaseOutput?.().catch((error: unknown) => console.warn("Audio output cleanup failed:", error))
			} finally {
				playback.finish()
			}
		}
	}
}

/** Sample performances share the foreground reservation, gain and breathing/microphone gate. */
export async function playAudioFile(path: string, signal?: AbortSignal): Promise<void> {
	await playFile(path, loadDeviceSettings().audioOutputDevices ?? [], signal)
}

/** Live 24 kHz mono PCM shares exactly the same output, gain, stop and listening gate as saved clips. */
export async function playAudioStream(
	stream: AsyncIterable<Uint8Array> | ((signal: AbortSignal) => AsyncIterable<Uint8Array>),
	signal?: AbortSignal,
): Promise<void> {
	await playFile("", loadDeviceSettings().audioOutputDevices ?? [], signal, stream)
}

/** Apply a saved gain to a speech clip already in progress. */
export async function applySpeechVolume(): Promise<void> {
	const playback = active
	if (!playback?.pid) return
	const { stdout } = await exec("pactl", ["--format=json", "list", "sink-inputs"], { timeout: 5000 })
	const streams = JSON.parse(stdout) as { index: number; properties?: Record<string, string> }[]
	for (const stream of streams) {
		if (active !== playback) return
		if (stream.properties?.["application.process.id"] !== String(playback.pid)) continue
		await exec(
			"pactl",
			[
				"set-sink-input-volume",
				String(stream.index),
				String(Math.round((loadDeviceSettings().speechVolume ?? 1) * 65536)),
			],
			{ timeout: 5000 },
		)
	}
}

export async function playAudioAsset(assetId: string, signal?: AbortSignal): Promise<void> {
	const asset = getAsset(assetId)
	const path = getAssetPath(assetId)
	if (!asset || !path) error(404, "Audio attachment not found")
	if (asset.mimeType === SPEECH_RECIPE_MIME) {
		const { readSpeech, playSpeech } = await import("./speech-replay")
		await playSpeech(await readSpeech(assetId), signal)
		return
	}
	if (!asset.mimeType.startsWith("audio/")) error(415, "Attachment is not audio")
	if ((await stat(path)).size > 10 * 1024 * 1024) error(413, "Audio exceeds the 10 MiB playback limit")
	await playFile(path, loadDeviceSettings().audioOutputDevices ?? [], signal)
}

/** Process shutdown owns playback across users and waits for process/notification cleanup. */
export async function shutdownAudioPlayback(): Promise<void> {
	shuttingDown = true
	const playback = active
	if (!playback) return
	playback.controller.abort()
	await playback.done
}

export function stopAudioPlayback(): void {
	if (active?.userId === currentUserId()) active.controller.abort()
}

/** Test the draft selection without saving settings or generating speech. */
export async function testAudioOutput(devices: string[]): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "clara-audio-test-"))
	try {
		const path = join(dir, "test.wav")
		await writeFile(path, testTone())
		await playFile(path, devices)
	} finally {
		await rm(dir, { recursive: true, force: true })
	}
}

function testTone(): Buffer {
	const rate = 24000
	const samples = rate
	const bytes = Buffer.alloc(44 + samples * 2)
	bytes.write("RIFF", 0)
	bytes.writeUInt32LE(bytes.length - 8, 4)
	bytes.write("WAVEfmt ", 8)
	bytes.writeUInt32LE(16, 16)
	bytes.writeUInt16LE(1, 20)
	bytes.writeUInt16LE(1, 22)
	bytes.writeUInt32LE(rate, 24)
	bytes.writeUInt32LE(rate * 2, 28)
	bytes.writeUInt16LE(2, 32)
	bytes.writeUInt16LE(16, 34)
	bytes.write("data", 36)
	bytes.writeUInt32LE(samples * 2, 40)
	for (let i = 0; i < samples; i++) {
		const envelope = Math.min(1, i / 1200, (samples - i) / 1200)
		bytes.writeInt16LE(Math.round(3000 * envelope * Math.sin((2 * Math.PI * 440 * i) / rate)), 44 + i * 2)
	}
	return bytes
}
