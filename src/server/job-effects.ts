import { errorMessage } from "@clara/shared"
import { currentUserId } from "$lib/server/core/users"
import { RuntimeShutdownError } from "$lib/server/core/shutdown"
import { JobStorageError } from "$lib/server/tools/jobs/records"
import { MediaPublishedError } from "$lib/server/chat/media-records"

interface ProviderInput {
	operation: "tool-effect"
	effect?: Record<string, unknown>
}
interface ProviderFailure {
	message: string
	storage: boolean
	provider?: unknown
	outcomeUnknown: boolean
	status?: number | string
	body?: string
	published?: boolean
	code?: string
	errno?: number
	timeout?: boolean
	reason?: string
}

function providerFailure(error: unknown): ProviderFailure {
	const details =
		error && typeof error === "object"
			? (error as {
					status?: unknown
					body?: unknown
					code?: unknown
					errno?: unknown
					timeout?: unknown
					reason?: unknown
					provider?: unknown
					outcomeUnknown?: unknown
					published?: unknown
				})
			: {}
	const cause = error instanceof MediaPublishedError ? error.cause : undefined
	const published =
		typeof details.published === "boolean"
			? details.published
			: cause && typeof cause === "object" && "published" in cause && typeof cause.published === "boolean"
				? cause.published
				: undefined
	return {
		message: errorMessage(error),
		storage: error instanceof JobStorageError,
		...(details.provider && typeof details.provider === "object" ? { provider: details.provider } : {}),
		...(typeof details.status === "number" || typeof details.status === "string" ? { status: details.status } : {}),
		...(typeof details.body === "string" ? { body: details.body } : {}),
		...(published === undefined ? {} : { published }),
		...(typeof details.code === "string" ? { code: details.code } : {}),
		...(typeof details.errno === "number" ? { errno: details.errno } : {}),
		...(typeof details.timeout === "boolean" ? { timeout: details.timeout } : {}),
		...(typeof details.reason === "string" ? { reason: details.reason } : {}),
		outcomeUnknown: !!details.outcomeUnknown,
	}
}

const leafControllers = new Map<string, AbortController>()
function leafIdentity(input: Record<string, unknown>) {
	if (typeof input.physicalId !== "string" || !input.physicalId) throw new Error("Physical leaf identity is required")
	return JSON.stringify([currentUserId(), input.physicalId])
}
export function cancelPhysicalLeaf(input: Record<string, unknown>) {
	const abort = leafControllers.get(leafIdentity(input))
	if (!abort) return false
	if (!abort.signal.aborted)
		abort.abort(input.shutdown === true ? new RuntimeShutdownError() : new Error("Tool invocation cancelled"))
	return true
}

/** Finite M5 application/device work. Native Go owns its handle and receipt. */
export async function physicalLeafEffect(input: Record<string, unknown>) {
	const effect = input.effect as Record<string, unknown> | undefined
	const leaves = [
		"audio-request",
		"audio-capture",
		"speech-playback",
		"media-process",
		"media-preset-update",
		"url-summarizer",
		"display-request",
		"speech-prepare",
		"display-speech",
		"sound",
	]
	if (input.operation !== "tool-effect" || !leaves.includes(String(effect?.kind)))
		throw new Error("Unknown application physical leaf")
	const key = leafIdentity(input)
	if (leafControllers.has(key)) throw new Error("Physical leaf is already admitted")
	const abort = new AbortController()
	leafControllers.set(key, abort)

	try {
		return {
			value: (await executeEffect(input as unknown as ProviderInput, abort.signal)) ?? null,
		}
	} catch (error) {
		return { failure: providerFailure(error) }
	} finally {
		leafControllers.delete(key)
	}
}

async function executeEffect({ operation, effect }: ProviderInput, signal: AbortSignal): Promise<unknown> {
	signal.throwIfAborted()
	switch (operation) {
		case "tool-effect": {
			if (effect?.kind === "audio-request") {
				const { audioRequest } = await import("$lib/server/audio/engine")
				const { op, ...args } = effect.request as { op: string; [key: string]: unknown }
				return audioRequest(op, args, signal)
			}
			if (effect?.kind === "audio-capture") {
				const { captureAudio } = await import("$lib/server/audio/capture")
				return captureAudio(
					effect.seconds as number,
					undefined,
					signal,
					effect.options as Parameters<typeof captureAudio>[3],
				)
			}
			if (effect?.kind === "speech-playback") {
				const { playSpeech } = await import("$lib/server/integrations/speech-replay")
				return playSpeech(
					effect.speech as Parameters<typeof playSpeech>[0],
					signal,
					effect.controls as Parameters<typeof playSpeech>[2],
				)
			}
			if (effect?.kind === "media-process") {
				const { stitchVideos, extractVideoFrame } = await import("$lib/server/chat/video-frames")
				const request = effect.request as Record<string, unknown>
				if (request.op === "stitch-videos")
					return stitchVideos(
						request.ids as string[],
						request.includeAudio as boolean,
						request.filename as string,
						signal,
					)
				if (request.op === "extract-frame")
					return extractVideoFrame(
						request.id as string,
						request.frame as Parameters<typeof extractVideoFrame>[1],
						signal,
					)
				throw new Error("Unknown media processing operation")
			}
			if (effect?.kind === "media-preset-update") {
				const { editBreathingPresets, getBreathingMediaFile, updateBreathingMedia } =
					await import("$lib/server/integrations/breathing-presets")
				return editBreathingPresets(async () => {
					const id = effect.id as string
					if (!(await getBreathingMediaFile(id))) return null
					await updateBreathingMedia(id, effect.patch as Parameters<typeof updateBreathingMedia>[1])
					return getBreathingMediaFile(id)
				})
			}
			if (effect?.kind === "url-summarizer") {
				const baseURL = new URL(effect.baseURL as string).toString().replace(/\/$/, "")
				const response = await fetch(`${baseURL}/v1/articles/read`, {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(effect.body),
				})
				const body: unknown = response.ok ? await response.json() : await response.text().catch(() => "")
				return { status: response.status, body }
			}
			if (effect?.kind === "display-request") {
				const { sendDisplayRequest } = await import("$lib/server/display/client")
				return sendDisplayRequest(effect as unknown as Parameters<typeof sendDisplayRequest>[0], signal)
			}
			if (effect?.kind === "speech-prepare") {
				const { prepareSpeech } = await import("$lib/server/integrations/tts")
				return prepareSpeech(effect.input as Parameters<typeof prepareSpeech>[0], signal)
			}
			if (effect?.kind === "display-speech") {
				const { playSpeechOnDisplay } = await import("$lib/server/display/client")
				const speech = effect.speech as Parameters<typeof playSpeechOnDisplay>[0]
				return effect.controls === undefined
					? playSpeechOnDisplay(speech, signal)
					: playSpeechOnDisplay(speech, signal, effect.controls as Parameters<typeof playSpeechOnDisplay>[2])
			}
			if (effect?.kind === "sound") {
				if (effect.method === "catalog")
					return (await import("$lib/server/integrations/sound-library")).availableSounds()
				const { playSoundSequence, stopSoundPlayback } = await import("$lib/server/integrations/sound-renderer")
				if (effect.method === "stop") return stopSoundPlayback()
				if (effect.method === "play") {
					const { waitForResponseSoundLoop } = await import("$lib/server/integrations/breathing")
					await waitForResponseSoundLoop(effect.messageId as number | undefined, signal)
					return playSoundSequence(effect.sequence as string, signal, {
						duration: effect.duration as string | undefined,
						messageId: effect.messageId as number | undefined,
					})
				}
				throw new Error(`Unknown sound operation ${String(effect.method)}`)
			}

			throw new Error(`Physical tool effect ${String(effect?.kind)} is unavailable`)
		}
		default:
			throw new Error("Unknown physical job provider")
	}
}
