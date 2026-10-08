import { execFile } from "node:child_process"
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { getAsset, getAssetPath } from "../chat/assets"
import { loadDeviceSettings } from "../core/settings"
import { currentUserId } from "../core/users"
import { error } from "../http-kit"
import { notifySpeechPlayback } from "./audio-playback-events"

const exec = promisify(execFile)
interface SpeechPlayback {
	userId: string
	controller: AbortController
	pid?: number
}
let active: SpeechPlayback | null = null

export function isAudioPlaybackActive(): boolean {
	return active !== null
}

export interface AudioOutput {
	id: string
	label: string
	isDefault: boolean
	available: boolean
}

export async function audioOutputs(): Promise<{ outputs: AudioOutput[] }> {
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
			outputs: sinks.map((sink) => ({
				id: sink.name,
				label: sink.description || sink.name,
				isDefault: sink.name === defaultName.trim(),
				available: sink.ports?.find((port) => port.name === sink.active_port)?.availability !== "not available",
			})),
		}
	} catch {
		error(503, "Clara's audio outputs are unavailable. Check the host audio service and pactl installation.")
	}
}

async function playFile(path: string, device: string, signal?: AbortSignal): Promise<void> {
	signal?.throwIfAborted()
	if (active) error(409, "Clara is already playing audio. Stop it before playing another clip.")
	const playback: SpeechPlayback = { userId: currentUserId(), controller: new AbortController() }
	active = playback
	try {
		await notifySpeechPlayback(true)
		const { outputs } = await audioOutputs()
		const sink = device
			? outputs.find((output) => output.id === device)
			: outputs.find((output) => output.isDefault)
		if (!sink?.available)
			error(409, "The selected audio output is disconnected or unavailable. Choose another output in Settings.")
		const playing = exec(
			"paplay",
			[
				`--device=${sink.id}`,
				"--client-name=Clara",
				"--stream-name=Clara speech",
				`--property=clara.user.id=${playback.userId}`,
				`--volume=${Math.round((loadDeviceSettings().speechVolume ?? 1) * 65536)}`,
				"--property=node.dont-fallback=true",
				"--property=node.dont-reconnect=true",
				path,
			],
			{
				timeout: 180_000,
				maxBuffer: 64 * 1024,
				signal: signal ? AbortSignal.any([signal, playback.controller.signal]) : playback.controller.signal,
			},
		) as ReturnType<typeof exec> & { child?: { pid?: number } }
		playback.pid = playing.child?.pid
		await playing
	} catch (err) {
		if (playback.controller.signal.aborted) throw new Error("Playback stopped", { cause: err })
		throw err
	} finally {
		if (active === playback) {
			active = null
			await notifySpeechPlayback(false)
		}
	}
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
	if (!asset.mimeType.startsWith("audio/")) error(415, "Attachment is not audio")
	if ((await stat(path)).size > 10 * 1024 * 1024) error(413, "Audio exceeds the 10 MiB playback limit")
	await playFile(path, loadDeviceSettings().audioOutputDevice ?? "", signal)
}

export function stopAudioPlayback(): void {
	if (active?.userId === currentUserId()) active.controller.abort()
}

/** Test the draft selection without saving settings or generating speech. */
export async function testAudioOutput(device: string): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "clara-audio-test-"))
	try {
		const path = join(dir, "test.wav")
		await writeFile(path, testTone())
		await playFile(path, device)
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
