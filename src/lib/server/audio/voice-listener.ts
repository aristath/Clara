import runtime from "../core/runtime-config.ts"
import { spawn, type ChildProcess } from "node:child_process"
import { homedir } from "node:os"
import { resolve } from "node:path"
import { createInterface } from "node:readline"
import { randomUUID } from "node:crypto"
import type { VoiceListenerStatus } from "@clara/shared"
import { loadDeviceSettings } from "../core/settings"
import { currentUserId, loadProfiles, runWithUserContext } from "../core/users"
import { audioInputs, isAudioRecordingActive } from "../integrations/audio-input"
import { isAudioPlaybackActive } from "../integrations/audio-output"
import { openPairedRecognition } from "./paired-recognition"
import { audioConfig } from "./config"
import { requireVoiceChat, submitVoiceCommand } from "./voice-command"

import { focusedVoiceTarget } from "./voice-focus"
import { subscribeSessionChanges } from "./session-changes"
import { openInputMeter } from "../integrations/input-meter"

const FRAME = 2560 // 80ms, int16 mono 16kHz
const SILENCE_FRAMES = Math.ceil(5_000 / 80) // Resume within five seconds to keep the same utterance.
type Wake = NonNullable<ReturnType<typeof loadDeviceSettings>["wakeWord"]> & { clientId?: string; paused?: boolean }
type Phase = VoiceListenerStatus["phase"]
let phase: Phase = "disabled",
	partial = "",
	error = "",
	warning = "",
	utteranceId = ""
let wakeDetected = false
let target: Pick<VoiceListenerStatus, "sessionId" | "clientId" | "mode"> = {
	sessionId: null,
	clientId: null,
	mode: null,
}
let owner = "",
	fingerprint = "",
	current: Listener | null = null

interface Listener {
	controller: AbortController
	children: ChildProcess[]
	stream: ReturnType<typeof openPairedRecognition> | null
	frameCount: number
	quietFrames: number
	finishing: boolean
	cooldown: number
	inputIds: Set<string>
}

export function voiceListenerStatus(sessionId?: string, clientId?: string): VoiceListenerStatus {
	const empty: VoiceListenerStatus = {
		phase: "disabled",
		partial: "",
		error: "",
		owned: false,
		sessionId: null,
		clientId: null,
		mode: null,
		utteranceId: null,
		wakeDetected: false,
	}
	if (
		(owner && owner !== currentUserId()) ||
		(sessionId && sessionId !== target.sessionId) ||
		(clientId && clientId !== target.clientId)
	)
		return empty
	if (target.sessionId) {
		const selected = focusedVoiceTarget()
		if (
			selected?.userId !== owner ||
			selected.sessionId !== target.sessionId ||
			selected.clientId !== target.clientId ||
			selected.mode !== target.mode
		)
			return empty
		try {
			requireVoiceChat(target.sessionId)
		} catch {
			return empty
		}
	}
	return { phase, partial, error, owned: true, ...target, utteranceId: utteranceId || null, wakeDetected, warning }
}

export async function stopVoiceListener(): Promise<void> {
	const old = current
	current = null
	fingerprint = ""
	phase = "disabled"
	partial = ""
	error = ""
	warning = ""
	utteranceId = ""
	wakeDetected = false
	target = { sessionId: null, clientId: null, mode: null }
	if (!old) return
	old.controller.abort()
	old.stream?.cancel()
	await Promise.all(
		old.children.map(
			(child) =>
				new Promise<void>((done) => {
					if (child.exitCode !== null || child.signalCode !== null) {
						done()
						return
					}
					const force = setTimeout(() => child.kill("SIGKILL"), 2000)
					child.once("close", () => {
						clearTimeout(force)
						done()
					})
					child.kill("SIGTERM")
				}),
		),
	)
}

/** Prevent configuration queued before shutdown from recreating microphone processes. */
let shuttingDown = false
export async function shutdownVoiceListener(): Promise<void> {
	shuttingDown = true
	await configuration.catch(() => undefined)
	await stopVoiceListener()
}

/** Called at startup and after settings change; one host listener has one user owner. */
let configuration = Promise.resolve()
export function configureVoiceListener(): Promise<void> {
	if (shuttingDown) return Promise.resolve()
	configuration = configuration.catch(() => undefined).then(configure)
	return configuration
}
subscribeSessionChanges(() => {
	void configureVoiceListener()
})
const retryDevices = setInterval(() => {
	if (warning && current && phase === "listening" && !current.stream && !current.finishing)
		void configureVoiceListener().catch(() => undefined)
}, 5000)
retryDevices.unref()

async function configure(): Promise<void> {
	if (shuttingDown) return
	const settings = loadDeviceSettings()
	let selectedTarget = focusedVoiceTarget()
	if (selectedTarget) {
		try {
			runWithUserContext(selectedTarget.userId, () => requireVoiceChat(selectedTarget!.sessionId))
		} catch {
			selectedTarget = null
		}
	}
	const wake: Wake | null = selectedTarget
		? {
				phrase: settings.wakeWord?.phrase ?? "Clara",
				threshold: settings.wakeWord?.threshold ?? 0.1,
				enabled: true,
				...selectedTarget,
			}
		: null
	const next = JSON.stringify({ input: settings.audioInputDevices, wake })
	if (next === fingerprint && (current || selectedTarget?.paused)) {
		if (!warning || !current || current.stream || current.finishing || phase !== "listening") return
		const { inputs } = await audioInputs()
		const selected = settings.audioInputDevices?.length
			? settings.audioInputDevices
			: inputs.filter((input) => input.isDefault).map((input) => input.id)
		const available = selected.filter((id) =>
			inputs.some((input) => input.id === id && input.available && !input.muted),
		)
		if (
			!current ||
			current.stream ||
			current.finishing ||
			JSON.stringify([...current.inputIds].sort()) === JSON.stringify(available.sort())
		)
			return
	}
	await stopVoiceListener()
	if (shuttingDown) return
	fingerprint = next
	owner = wake?.userId ?? ""
	if (!wake?.enabled) return
	const destination: typeof target = {
		sessionId: wake.sessionId,
		clientId: wake.clientId ?? null,
		mode: wake.mode ?? "wake",
	}
	target = destination
	if (wake.paused) {
		phase = "paused"
		return
	}
	const listener: Listener = {
		controller: new AbortController(),
		children: [],
		stream: null,
		frameCount: 0,
		quietFrames: 0,
		finishing: false,
		cooldown: 0,
		inputIds: new Set(),
	}
	current = listener
	phase = "starting"
	try {
		if (!owner || !(await loadProfiles()).some((profile) => profile.id === owner))
			throw new Error("Open a chat and enable listening in its chat settings")
		if (current !== listener) return
		await runWithUserContext(wake.userId!, () => start(listener, wake, settings.audioInputDevices ?? []))
	} catch (failure) {
		if (current !== listener) return
		await stopVoiceListener()
		target = destination
		phase = "error"
		error = failure instanceof Error ? failure.message : "The wake listener could not start"
	}
}

async function start(listener: Listener, wake: Wake, devices: string[]) {
	const destination = { ...target }
	requireVoiceChat(wake.sessionId)
	const { inputs } = await audioInputs()
	if (current !== listener) return
	const selected = devices.length ? devices : inputs.filter((input) => input.isDefault).map((input) => input.id)
	const microphones = [...new Set(selected)].flatMap((id, backendIndex) => {
		const input = inputs.find((item) => item.id === id)
		if (!input?.available || input.muted) {
			warning =
				"Some selected microphones are unavailable or muted; listening uses the remaining selected microphones."
			return []
		}
		return [{ ...input, backendIndex }]
	})
	if (!microphones.length)
		throw new Error("The selected microphones are unavailable or muted. Choose another microphone in Settings.")
	if (microphones.length > audioConfig().streamingBaseURLs.length)
		throw new Error("More microphones selected than configured transcription instances")
	const root = resolve(homedir(), runtime.audio.wakeRoot)
	interface Frame {
		frame: Buffer
		wake: boolean
		speech: boolean
	}
	const queues = new Map(microphones.map((mic) => [mic.id, new Map<number, Frame>()]))
	const liveDevices = listener.inputIds
	for (const mic of microphones) liveDevices.add(mic.id)
	const captureStarts = new Map<string, () => void>()
	const laneChildren = new Map<string, ChildProcess[]>()
	function launchCaptures() {
		if ([...liveDevices].every((id) => captureStarts.has(id))) {
			for (const begin of captureStarts.values()) begin()
			captureStarts.clear()
		}
	}
	let nextFrame = 0
	const prebuffer: Map<string, Buffer>[] = []
	const backlog: { frames: Map<string, Buffer>; event: { wake: boolean; speech: boolean } }[] = []
	const fatal = () => {
		if (current !== listener) return
		void stopVoiceListener().then(() => {
			if (!current) {
				target = destination
				phase = "error"
				error = "The microphones or CPU wake detector disconnected. Check Settings and re-enable listening."
			}
		})
	}
	function consume(frames: Map<string, Buffer>, event: { wake: boolean; speech: boolean }) {
		if (isAudioPlaybackActive() || isAudioRecordingActive()) {
			prebuffer.length = 0
			listener.cooldown = Date.now() + 1500
			if (listener.stream && !listener.finishing) {
				listener.stream.cancel()
				listener.stream = null
				listener.frameCount = 0
			}
			if (!listener.finishing) {
				phase = "paused"
				partial = ""
				wakeDetected = false
			}
			return
		}
		if (listener.finishing) {
			if (wake.mode === "always-on") {
				if (backlog.length >= 100) throw new Error("Transcription cannot keep up with the microphones")
				backlog.push({ frames, event })
			} else prebuffer.length = 0
			return
		}
		if (Date.now() < listener.cooldown) {
			prebuffer.length = 0
			return
		}
		if (phase === "paused") phase = "listening"
		if (listener.stream) {
			listener.frameCount++
			listener.stream.write(frames)
			listener.quietFrames = event.speech ? 0 : listener.quietFrames + 1
			if (listener.quietFrames >= SILENCE_FRAMES || listener.frameCount >= 1500) {
				prebuffer.length = 0
				void finish(listener, wake).then(() => {
					try {
						while (backlog.length && !listener.finishing && current === listener) {
							const next = backlog.shift()!
							consume(next.frames, next.event)
						}
					} catch {
						fatal()
					}
				})
			}
			return
		}
		prebuffer.push(frames)
		if (prebuffer.length > 25) prebuffer.shift()
		if (wake.mode === "always-on" ? !event.speech : !event.wake) return
		requireVoiceChat(wake.sessionId)
		error = ""
		utteranceId = randomUUID()
		const recognitionId = utteranceId
		wakeDetected = wake.mode !== "always-on" && event.wake
		partial = ""
		phase = "recording"
		listener.frameCount = prebuffer.length
		listener.quietFrames = 0
		listener.stream = openPairedRecognition(
			microphones.filter((mic) => liveDevices.has(mic.id)),
			listener.controller.signal,
			(text) => {
				if (
					current === listener &&
					!listener.controller.signal.aborted &&
					utteranceId === recognitionId &&
					(phase === "recording" || phase === "transcribing")
				)
					partial = text
			},
			wake.mode === "always-on" ? undefined : wake.phrase,
		)
		for (const buffered of prebuffer) listener.stream.write(buffered)
		prebuffer.length = 0
	}
	function drain() {
		while (liveDevices.size && [...liveDevices].every((id) => queues.get(id)!.has(nextFrame))) {
			const frames = new Map<string, Buffer>()
			let speech = false,
				woke = false
			for (const id of liveDevices) {
				const frame = queues.get(id)!.get(nextFrame)!
				queues.get(id)!.delete(nextFrame)
				frames.set(id, frame.frame)
				speech ||= frame.speech
				woke ||= frame.wake
			}
			nextFrame++
			consume(frames, { speech, wake: woke })
		}
	}
	for (const microphone of microphones) {
		const children: ChildProcess[] = []
		laneChildren.set(microphone.id, children)
		const detector = spawn(
			resolve(root, ".venv/bin/python"),
			[resolve(process.cwd(), "scripts/clara-voice-detector.py")],
			{
				stdio: ["pipe", "pipe", "ignore"],
				env: { ...process.env, CLARA_PARENT_PID: String(process.pid) },
			},
		)
		children.push(detector)
		listener.children.push(detector)
		const failed = () => {
			if (current !== listener || !liveDevices.delete(microphone.id)) return
			warning = `${microphone.label} disconnected; listening uses the remaining selected microphones.`
			listener.stream?.drop(microphone.id, "Microphone disconnected")
			for (const child of children) child.kill("SIGTERM")
			if (!liveDevices.size) {
				fatal()
				return
			}
			queues.delete(microphone.id)
			captureStarts.delete(microphone.id)
			launchCaptures()
			try {
				if (!liveDevices.size) {
					fatal()
					return
				}
				drain()
			} catch {
				fatal()
			}
		}
		detector.on("error", failed)
		detector.on("close", failed)
		detector.stdin.on("error", failed)
		detector.stdin.write(
			JSON.stringify({ phrase: wake.phrase, threshold: wake.threshold, mode: wake.mode ?? "wake" }) + "\n",
		)
		const pending = new Map<number, Buffer>()
		let index = 0,
			residual = Buffer.alloc(0),
			started = false
		const readyTimeout = setTimeout(failed, 15_000)
		listener.controller.signal.addEventListener("abort", () => clearTimeout(readyTimeout), { once: true })
		createInterface({ input: detector.stdout }).on("line", (line) => {
			if (current !== listener || !liveDevices.has(microphone.id)) return
			try {
				if (line.length > 4096) throw new Error("Detector response too large")
				const decoded: unknown = JSON.parse(line)
				if (!decoded || typeof decoded !== "object" || Array.isArray(decoded))
					throw new Error("Invalid detector response")
				const event = decoded as Record<string, unknown>
				if (event.type === "ready" && !started) {
					if (event.provider !== "cpu" || event.phrase !== wake.phrase)
						throw new Error("Invalid detector readiness")
					started = true
					clearTimeout(readyTimeout)
					captureStarts.set(microphone.id, () => {
						const capture = spawn(
							resolve(root, ".venv/bin/python"),
							[
								resolve(process.cwd(), "scripts/clara-voice-detector.py"),
								"--capture",
								`--device=${microphone.id}`,
								"--raw",
								"--format=s16le",
								"--rate=16000",
								"--channels=1",
								"--latency-msec=80",
								"--process-time-msec=40",
								"--client-name=Clara",
								"--stream-name=Clara wake listener",
								"--property=node.dont-fallback=true",
								"--property=node.dont-reconnect=true",
							],
							{
								stdio: ["ignore", "pipe", "ignore"],
								env: { ...process.env, CLARA_PARENT_PID: String(process.pid) },
							},
						)
						children.push(capture)
						listener.children.push(capture)
						const meter = openInputMeter(wake.userId!)
						listener.controller.signal.addEventListener("abort", meter.close, { once: true })
						capture.once("close", meter.close)
						capture.once("error", meter.close)
						capture.on("error", failed)
						capture.on("close", failed)
						capture.stdout.on("data", (bytes: Buffer) => {
							if (current !== listener || !liveDevices.has(microphone.id)) return
							meter.write(bytes)
							residual = Buffer.concat([residual, bytes])
							while (residual.length >= FRAME) {
								if (pending.size >= 64 || detector.stdin.writableLength > FRAME * 64) {
									failed()
									return
								}
								const frame = Buffer.from(residual.subarray(0, FRAME))
								residual = residual.subarray(FRAME)
								pending.set(index++, frame)
								detector.stdin.write(frame)
							}
						})
						if (phase === "starting") phase = "listening"
					})
					launchCaptures()
					return
				}
				if (
					event.type !== "frame" ||
					typeof event.index !== "number" ||
					!Number.isInteger(event.index) ||
					typeof event.wake !== "boolean" ||
					typeof event.speech !== "boolean"
				)
					throw new Error("Invalid wake detector response")
				const selected = focusedVoiceTarget()
				if (selected?.paused) return
				if (
					!selected ||
					selected.userId !== wake.userId ||
					selected.sessionId !== wake.sessionId ||
					selected.clientId !== wake.clientId ||
					selected.mode !== (wake.mode ?? "wake")
				) {
					fatal()
					return
				}
				requireVoiceChat(wake.sessionId)
				const frame = pending.get(event.index)
				if (!frame) throw new Error("Invalid microphone frame sequence")
				pending.delete(event.index)
				queues.get(microphone.id)!.set(event.index, { frame, wake: event.wake, speech: event.speech })
				if (queues.get(microphone.id)!.size >= 64) {
					for (const id of [...liveDevices]) {
						if (queues.get(id)!.has(nextFrame)) continue
						liveDevices.delete(id)
						for (const child of laneChildren.get(id) ?? []) child.kill("SIGTERM")
						queues.delete(id)
						listener.stream?.drop(id, "Microphone stopped delivering audio")
						warning =
							"A selected microphone stopped delivering audio; listening uses the remaining microphones."
					}
				}
				if (!liveDevices.size) {
					fatal()
					return
				}
				drain()
			} catch {
				failed()
			}
		})
	}
}

async function finish(listener: Listener, wake: Wake) {
	listener.finishing = true
	phase = "transcribing"
	const stream = listener.stream!
	try {
		const result = await stream.finish()
		if (current !== listener || listener.controller.signal.aborted) return
		const selected = focusedVoiceTarget()
		if (
			!selected ||
			selected.paused ||
			selected.userId !== wake.userId ||
			selected.sessionId !== wake.sessionId ||
			selected.clientId !== wake.clientId ||
			selected.mode !== (wake.mode ?? "wake")
		)
			return
		const text = result.text
		const failed = result.transcriptions.filter((record) => record.error)
		if (failed.length) warning = failed.map((record) => `${record.label}: ${record.error}`).join("; ")
		partial = text
		if (text) {
			if (result.transcriptions.length > 1 || failed.length)
				submitVoiceCommand(wake.sessionId, text, result.transcriptions)
			else submitVoiceCommand(wake.sessionId, text)
		}
	} catch (failure) {
		if (current === listener)
			error = failure instanceof Error ? failure.message : "Voice command could not be transcribed"
	} finally {
		stream.cancel()
		listener.stream = null
		listener.frameCount = 0
		listener.finishing = false
		listener.cooldown = Date.now() + (wake.mode === "always-on" ? 0 : 1500)
		if (current === listener) {
			phase = error ? "error" : "listening"
			if (!error) partial = ""
			wakeDetected = false
		}
	}
}
