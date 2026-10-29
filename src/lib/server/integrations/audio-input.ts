import { audioConfig } from "../audio/config"
import { execFile, spawn } from "node:child_process"
import { promisify } from "node:util"
import { saveAssetBuffer } from "../chat/assets"
import { currentUserId } from "../core/users"
import { loadDeviceSettings } from "../core/settings"
import { openInputMeter } from "./input-meter"

const exec = promisify(execFile)
let active: { userId: string; controller: AbortController } | null = null

export interface AudioInputDevice {
	id: string
	label: string
	isDefault: boolean
	available: boolean
	muted: boolean
}

export async function audioInputs(): Promise<{ inputs: AudioInputDevice[] }> {
	try {
		const { stdout } = await exec("pactl", ["--format=json", "list", "sources"], {
			timeout: 5000,
			maxBuffer: 1024 * 1024,
		})
		const { stdout: defaultName } = await exec("pactl", ["get-default-source"], { timeout: 5000 })
		const sources = JSON.parse(stdout) as {
			name: string
			description: string
			monitor_of_sink?: unknown
			mute?: boolean
			active_port?: string
			ports?: { name: string; availability: string }[]
		}[]
		return {
			inputs: sources
				.filter(
					(source) =>
						!source.name.endsWith(".monitor") &&
						(source.monitor_of_sink === undefined ||
							source.monitor_of_sink === null ||
							source.monitor_of_sink === 4294967295),
				)
				.map((source) => ({
					id: source.name,
					label: source.description || source.name,
					isDefault: source.name === defaultName.trim(),
					muted: source.mute === true,
					available:
						source.ports?.find((port) => port.name === source.active_port)?.availability !==
						"not available",
				})),
		}
	} catch {
		throw new Error("Clara's microphones are unavailable. Check the host audio service and pactl installation.")
	}
}

export function stopAudioRecording(): void {
	if (active?.userId === currentUserId()) active.controller.abort()
}

export function isAudioRecordingActive(): boolean {
	return active !== null
}

/** Explicit, bounded host capture; never switches to another source. */
export async function recordAudioAsset(
	durationSeconds: number,
	device = loadDeviceSettings().audioInputDevices?.[0] ?? "",
	signal?: AbortSignal,
	onPcm?: (chunk: Buffer) => void,
) {
	if (
		!Number.isSafeInteger(durationSeconds) ||
		durationSeconds < 1 ||
		durationSeconds * 32000 > audioConfig().limits.maxAudioBytes
	)
		throw new Error("duration_seconds must be a positive integer within the configured audio byte limit")
	signal?.throwIfAborted()
	if (active) throw new Error("Clara is already recording. Stop the active recording first.")
	const recording = { userId: currentUserId(), controller: new AbortController() }
	active = recording
	try {
		const { inputs } = await audioInputs()
		const source = device ? inputs.find((input) => input.id === device) : inputs.find((input) => input.isDefault)
		if (!source?.available)
			throw new Error(
				"The selected microphone is disconnected or unavailable. Choose another microphone in Settings.",
			)
		if (source.muted) throw new Error("The selected microphone is muted. Unmute it before recording.")
		const combined = signal ? AbortSignal.any([signal, recording.controller.signal]) : recording.controller.signal
		combined.throwIfAborted()
		const pcm = await capturePcm(source.id, durationSeconds, combined, onPcm)
		let peak = 0
		for (let i = 0; i < pcm.length; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)) / 32768)
		const asset = await saveAssetBuffer(wav(pcm), {
			filename: "clara-microphone.wav",
			mimeType: "audio/wav",
			source: "tool",
		})
		return { asset, device: source.id, microphone: source.label, durationMs: durationSeconds * 1000, peak }
	} finally {
		if (active === recording) active = null
	}
}

function capturePcm(
	device: string,
	seconds: number,
	signal: AbortSignal,
	onPcm?: (chunk: Buffer) => void,
): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		const expected = seconds * 16000 * 2
		const chunks: Buffer[] = []
		let livePcm = Buffer.alloc(0)
		let size = 0,
			complete = false,
			failure: Error | null = null
		const child = spawn(
			"parec",
			[
				`--device=${device}`,
				"--raw",
				"--format=s16le",
				"--rate=16000",
				"--channels=1",
				"--latency-msec=80",
				"--process-time-msec=40",
				"--client-name=Clara",
				"--stream-name=Clara microphone",
				"--property=node.dont-fallback=true",
				"--property=node.dont-reconnect=true",
			],
			{ stdio: ["ignore", "pipe", "ignore"] },
		)
		const meter = openInputMeter(currentUserId())
		const stop = (reason: Error) => {
			failure ??= reason
			child.kill("SIGTERM")
		}
		const abort = () => stop(new Error("Microphone recording cancelled"))
		const timeout = setTimeout(() => stop(new Error("Microphone recording timed out")), (seconds + 5) * 1000)
		const force = setTimeout(() => child.kill("SIGKILL"), (seconds + 7) * 1000)
		signal.addEventListener("abort", abort, { once: true })
		child.stdout.on("data", (chunk: Buffer) => {
			if (complete || failure) return
			const part = chunk.subarray(0, expected - size)
			meter.write(part)
			chunks.push(part)
			size += part.length
			// PulseAudio may emit large chunks; the ASR transport accepts at most 2s.
			if (onPcm) {
				livePcm = Buffer.concat([livePcm, part])
				const even = livePcm.length - (livePcm.length % 2)
				for (let offset = 0; offset < even; offset += 32000)
					onPcm(livePcm.subarray(offset, Math.min(offset + 32000, even)))
				livePcm = livePcm.subarray(even)
			}
			if (size === expected) {
				complete = true
				child.kill("SIGTERM")
			}
		})
		child.on("error", (err) => {
			failure = err
		})
		child.on("close", () => {
			meter.close()
			clearTimeout(timeout)
			clearTimeout(force)
			signal.removeEventListener("abort", abort)
			if (failure) reject(failure)
			else if (!complete) reject(new Error("The microphone disconnected before recording finished"))
			else resolve(Buffer.concat(chunks, expected))
		})
		if (signal.aborted) abort()
	})
}

export function wav(pcm: Buffer): Buffer {
	const header = Buffer.alloc(44)
	header.write("RIFF", 0)
	header.writeUInt32LE(36 + pcm.length, 4)
	header.write("WAVEfmt ", 8)
	header.writeUInt32LE(16, 16)
	header.writeUInt16LE(1, 20)
	header.writeUInt16LE(1, 22)
	header.writeUInt32LE(16000, 24)
	header.writeUInt32LE(32000, 28)
	header.writeUInt16LE(2, 32)
	header.writeUInt16LE(16, 34)
	header.write("data", 36)
	header.writeUInt32LE(pcm.length, 40)
	return Buffer.concat([header, pcm])
}
