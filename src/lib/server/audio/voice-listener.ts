import type { VoiceListenerStatus, VoiceTranscription } from "@clara/shared"
import { loadDeviceSettings } from "../core/settings"
import { currentUserId, loadProfiles, runWithUserContext } from "../core/users"
import { GoTransportError } from "../core/go-engine"
import { audioCall, audioRequest } from "./engine"
import { requireVoiceChat, submitVoiceCommand } from "./voice-command"
import { focusedVoiceChat, focusedVoiceTarget } from "./voice-focus"
import { subscribeSessionChanges } from "./session-changes"

type Target = NonNullable<ReturnType<typeof focusedVoiceTarget>>
interface Delivery {
	target: Target
	utteranceId: string
	text: string
	transcriptions?: VoiceTranscription[]
}
const empty = (): VoiceListenerStatus => ({
	phase: "disabled",
	partial: "",
	error: "",
	owned: false,
	sessionId: null,
	clientId: null,
	mode: null,
	utteranceId: null,
	wakeDetected: false,
})
let shuttingDown = false
let configuration = Promise.resolve()
let polling = false
let timer: ReturnType<typeof setInterval> | undefined
let generation = ""
let configurationError = ""

function sameTarget(a: Target | null, b: Pick<Target, "userId" | "sessionId" | "clientId" | "mode">): a is Target {
	return !!a && a.userId === b.userId && a.sessionId === b.sessionId && a.clientId === b.clientId && a.mode === b.mode
}
export function voiceListenerStatus(sessionId?: string, clientId?: string): VoiceListenerStatus {
	const selected = focusedVoiceTarget()
	if (
		selected &&
		(selected.userId !== currentUserId() ||
			(sessionId && sessionId !== selected.sessionId) ||
			(clientId && clientId !== selected.clientId))
	)
		return empty()
	if (selected) {
		try {
			requireVoiceChat(selected.sessionId)
		} catch {
			return empty()
		}
	}
	try {
		const status = audioCall<VoiceListenerStatus>("voice-status", { sessionId, clientId })
		if (
			status.sessionId &&
			(selected?.sessionId !== status.sessionId ||
				selected.clientId !== status.clientId ||
				selected.mode !== status.mode)
		)
			return empty()
		if (configurationError && selected)
			return {
				...status,
				phase: "error",
				error: configurationError,
				owned: true,
				sessionId: selected.sessionId,
				clientId: selected.clientId,
				mode: selected.mode,
			}
		return status
	} catch (error) {
		if (!selected) return empty()
		return {
			...empty(),
			phase: "error",
			owned: true,
			sessionId: selected.sessionId,
			clientId: selected.clientId,
			mode: selected.mode,
			error: error instanceof Error ? error.message : "Voice listener unavailable",
		}
	}
}
export async function stopVoiceListener(): Promise<void> {
	if (timer) clearInterval(timer)
	timer = undefined
	generation = ""
	configurationError = ""
	await audioRequest("voice-configure", { target: null })
}
export async function shutdownVoiceListener(): Promise<void> {
	shuttingDown = true
	await configuration.catch(() => undefined)
	await stopVoiceListener()
}
export function configureVoiceListener(): Promise<void> {
	if (shuttingDown) return Promise.resolve()
	configuration = configuration.catch(() => undefined).then(configure)
	return configuration
}
async function configure(): Promise<void> {
	if (shuttingDown) return
	const settings = loadDeviceSettings()
	let target = focusedVoiceTarget()
	if (target) {
		try {
			runWithUserContext(target.userId, () => requireVoiceChat(target!.sessionId))
		} catch {
			target = null
		}
	}
	if (!target) {
		await stopVoiceListener()
		return
	}
	try {
		if (!(await loadProfiles()).some((profile) => profile.id === target.userId))
			throw new Error("Open a chat and enable listening in its chat settings")
		if (shuttingDown) return
		const lease = focusedVoiceChat()
		if (!lease || !sameTarget(focusedVoiceTarget(), target)) return
		await audioRequest("voice-configure", {
			target: {
				...target,
				phrase: settings.wakeWord?.phrase ?? "Clara",
				threshold: settings.wakeWord?.threshold ?? 0.1,
				expiresAt: lease.expiresAt,
			},
			devices: settings.audioInputDevices ?? [],
		})
		configurationError = ""
		timer ??= setInterval(() => {
			void poll()
		}, 50)
		timer.unref()
	} catch (error) {
		await stopVoiceListener().catch(() => undefined)
		configurationError = error instanceof Error ? error.message : "The voice listener could not start"
		throw error
	}
}
async function poll(): Promise<void> {
	if (shuttingDown || polling) return
	polling = true
	try {
		const selected = focusedVoiceTarget()
		if (!selected) {
			await configureVoiceListener()
			return
		}
		const reply = await audioRequest<{ generation: string; deliveries: Delivery[] }>("voice-poll", {
			userId: selected.userId,
		})
		if (generation !== reply.generation) {
			generation = reply.generation
			await configureVoiceListener()
		}
		for (const delivery of reply.deliveries) {
			const current = focusedVoiceTarget()
			if (!sameTarget(current, delivery.target) || current.paused || shuttingDown) continue
			try {
				await runWithUserContext(current.userId, async () => {
					requireVoiceChat(current.sessionId)
					await submitVoiceCommand(current.sessionId, delivery.text, delivery.transcriptions)
				})
			} catch (error) {
				await audioRequest("voice-error", {
					userId: current.userId,
					utteranceId: delivery.utteranceId,
					partial: delivery.text,
					error: error instanceof Error ? error.message : "Voice command could not be submitted",
				})
			}
		}
	} catch (error) {
		if (error instanceof GoTransportError && error.recoverable) {
			generation = ""
			void configureVoiceListener().catch(() => undefined)
		}
	} finally {
		polling = false
	}
}
subscribeSessionChanges(() => {
	void configureVoiceListener().catch(() => undefined)
})
const retry = setInterval(() => {
	if (!shuttingDown && focusedVoiceTarget()) void configureVoiceListener().catch(() => undefined)
}, 5000)
retry.unref()
