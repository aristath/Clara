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
import { openRecognitionStream } from "../integrations/asr-stream"
import { interruptVoiceReply, requireVoiceChat, stripWakePhrase, submitVoiceCommand } from "./voice-command"

import { focusedVoiceTarget } from "./voice-focus"
import { subscribeSyncAvailable } from "../sync/change-signal"
import { openInputMeter } from "../integrations/input-meter"

const FRAME = 2560 // 80ms, int16 mono 16kHz
const SILENCE_FRAMES = Math.ceil(5_000 / 80) // Resume within five seconds to keep the same utterance.
type Wake = NonNullable<ReturnType<typeof loadDeviceSettings>["wakeWord"]> & { clientId?: string; paused?: boolean }
type Phase = VoiceListenerStatus["phase"]
let phase: Phase = "disabled",
	partial = "",
	error = "",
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
	stream: ReturnType<typeof openRecognitionStream> | null
	frameCount: number
	quietFrames: number
	finishing: boolean
	cooldown: number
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
	return { phase, partial, error, owned: true, ...target, utteranceId: utteranceId || null, wakeDetected }
}

export async function stopVoiceListener(): Promise<void> {
	const old = current
	current = null
	fingerprint = ""
	phase = "disabled"
	partial = ""
	error = ""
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
subscribeSyncAvailable((signal) => {
	if (signal.entities.includes("sessions")) void configureVoiceListener()
})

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
	const next = JSON.stringify({ input: settings.audioInputDevice, wake })
	if (next === fingerprint && (current || selectedTarget?.paused)) return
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
	}
	current = listener
	phase = "starting"
	try {
		if (!owner || !(await loadProfiles()).some((profile) => profile.id === owner))
			throw new Error("Open a chat and enable listening in its chat settings")
		if (current !== listener) return
		await runWithUserContext(wake.userId!, () => start(listener, wake, settings.audioInputDevice ?? ""))
	} catch (failure) {
		if (current !== listener) return
		await stopVoiceListener()
		target = destination
		phase = "error"
		error = failure instanceof Error ? failure.message : "The wake listener could not start"
	}
}

async function start(listener: Listener, wake: Wake, device: string) {
	const destination = { ...target }
	requireVoiceChat(wake.sessionId)
	const { inputs } = await audioInputs()
	if (current !== listener) return
	const microphone = device ? inputs.find((input) => input.id === device) : inputs.find((input) => input.isDefault)
	if (!microphone?.available || microphone.muted)
		throw new Error("The selected microphone is unavailable or muted. Choose another microphone in Settings.")
	const root = process.env.CLARA_WAKE_ROOT ?? resolve(homedir(), "clara-wakeword")
	const detector = spawn(
		resolve(root, ".venv/bin/python"),
		[resolve(process.cwd(), "scripts/clara-voice-detector.py")],
		{
			stdio: ["pipe", "pipe", "ignore"],
			env: { ...process.env, CLARA_WAKE_ROOT: root, CLARA_PARENT_PID: String(process.pid) },
		},
	)
	listener.children.push(detector)
	const failed = () => {
		if (current !== listener) return
		void stopVoiceListener().then(() => {
			if (!current) {
				target = destination
				phase = "error"
				error = "The microphone or CPU wake detector disconnected. Check Settings and re-enable listening."
			}
		})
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
	const prebuffer: Buffer[] = []
	const backlog: { frame: Buffer; event: { wake: boolean; speech: boolean } }[] = []
	function consume(frame: Buffer, event: { wake: boolean; speech: boolean }) {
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
				if (backlog.length >= 100) throw new Error("Transcription cannot keep up with the microphone")
				backlog.push({ frame, event })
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
			listener.stream.write(frame)
			listener.quietFrames = event.speech ? 0 : listener.quietFrames + 1
			if (listener.quietFrames >= SILENCE_FRAMES || listener.frameCount >= 1500) {
				prebuffer.length = 0
				void finish(listener, wake).then(() => {
					try {
						while (backlog.length && !listener.finishing && current === listener) {
							const next = backlog.shift()!
							consume(next.frame, next.event)
						}
					} catch {
						failed()
					}
				})
			}
			return
		}
		prebuffer.push(frame)
		if (prebuffer.length > 25) prebuffer.shift()
		if (wake.mode === "always-on" ? !event.speech : !event.wake) return
		requireVoiceChat(wake.sessionId)
		interruptVoiceReply(wake.sessionId)
		error = ""
		utteranceId = randomUUID()
		const recognitionId = utteranceId
		wakeDetected = wake.mode !== "always-on" && event.wake
		partial = ""
		phase = "recording"
		listener.frameCount = prebuffer.length
		listener.quietFrames = 0
		listener.stream = openRecognitionStream({}, listener.controller.signal, (event) => {
			if (
				current === listener &&
				!listener.controller.signal.aborted &&
				utteranceId === recognitionId &&
				(phase === "recording" || phase === "transcribing")
			)
				partial = wake.mode === "always-on" ? event.text.trim() : stripWakePhrase(event.text, wake.phrase)
		})
		for (const buffered of prebuffer) listener.stream.write(buffered)
		prebuffer.length = 0
	}
	const readyTimeout = setTimeout(failed, 15_000)
	listener.controller.signal.addEventListener("abort", () => clearTimeout(readyTimeout), { once: true })
	createInterface({ input: detector.stdout }).on("line", (line) => {
		if (current !== listener) return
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
				listener.children.push(capture)
				const meter = openInputMeter(wake.userId!)
				listener.controller.signal.addEventListener("abort", meter.close, { once: true })
				capture.once("close", meter.close)
				capture.once("error", meter.close)
				capture.on("error", failed)
				capture.on("close", failed)
				capture.stdout.on("data", (bytes: Buffer) => {
					if (current !== listener) return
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
				phase = "listening"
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
				failed()
				return
			}
			requireVoiceChat(wake.sessionId)
			const frame = pending.get(event.index)
			if (!frame) throw new Error("Invalid microphone frame sequence")
			pending.delete(event.index)
			consume(frame, { wake: event.wake, speech: event.speech })
		} catch {
			failed()
		}
	})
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
		const text = wake.mode === "always-on" ? result.text.trim() : stripWakePhrase(result.text, wake.phrase)
		partial = text
		if (text) submitVoiceCommand(wake.sessionId, text)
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
