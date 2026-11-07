import { timingSafeEqual } from "node:crypto"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { existsSync } from "node:fs"
import { createReadStream } from "node:fs"
import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { SHARED_DIR } from "../core/paths"
import { prepareSpeech, speechAudio } from "../integrations/tts"
import { speechInput, type SpeechPlayback } from "@clara/shared/speech"
import type { SpeechGenerationOptions } from "../tools/speech-parameters"
import { domainQueryAsync } from "../core/domain-client"

export const DISPLAY_EXPRESSIONS = ["calm", "happy", "curious", "thoughtful", "playful", "sleepy"] as const
export interface DisplayStatus {
	online: boolean
	mode: string
	expression: string
	text: string
	availability: "available" | "busy" | "quiet"
	brightness: number
	attention: { id: string; message: string; acknowledged: boolean; response?: string } | null
	audio_playing: boolean
	error?: string
}
export async function displayConfiguration() {
	let config: { url?: unknown; token?: unknown }
	try {
		config = JSON.parse(await readFile(join(SHARED_DIR, "phone-display.json"), "utf8")) as typeof config
	} catch (cause) {
		throw new Error("Clara's phone display is not configured. Read phone-display.md.", { cause })
	}
	if (typeof config.url !== "string" || typeof config.token !== "string" || config.token.length < 32)
		throw new Error("Invalid phone display configuration")
	const url = new URL(config.url)
	if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
		throw new Error("Invalid phone display URL")
	return { url: config.url.replace(/\/$/, ""), token: config.token }
}
export async function displayRequest(path: string, init: RequestInit = {}, timeout = 15_000) {
	const config = await displayConfiguration()
	const response = await fetch(config.url + path, {
		...init,
		headers: { ...init.headers, authorization: `Bearer ${config.token}` },
		signal: init.signal
			? AbortSignal.any([init.signal, AbortSignal.timeout(timeout)])
			: AbortSignal.timeout(timeout),
	})
	const result: unknown = await response.json()
	if (!response.ok)
		throw new Error(
			result && typeof result === "object" && "error" in result
				? String(result.error)
				: `Phone display HTTP ${response.status}`,
		)
	return result as DisplayStatus
}
export interface DisplayRequestEffect {
	path: string
	method: string
	body?: Record<string, unknown>
	timeoutMs: number
	file?: { path: string; size: number; mime: string; metadata: Record<string, unknown> }
}

async function displayApplication<T>(op: string, fields: Record<string, unknown> = {}): Promise<T> {
	const reply = await domainQueryAsync<T>({ domain: "display-application", op, ...fields })
	if (reply.error !== undefined)
		throw Object.assign(new Error(reply.error), { storage: reply.storage, errno: reply.errno })
	return reply.result
}

/** M5 owns the physical request and stream; the native owner supplies its plan. */
export async function sendDisplayRequest(effect: DisplayRequestEffect, signal?: AbortSignal): Promise<DisplayStatus> {
	const file = effect.file
	return displayRequest(
		effect.path,
		{
			method: effect.method,
			headers: file
				? {
						"content-type": file.mime,
						"content-length": String(file.size),
						"x-clara-display": Buffer.from(JSON.stringify(file.metadata)).toString("base64"),
					}
				: effect.body
					? { "content-type": "application/json" }
					: {},
			...(file
				? { body: createReadStream(file.path) as unknown as BodyInit, duplex: "half" }
				: effect.body
					? { body: JSON.stringify(effect.body) }
					: {}),
			signal,
		},
		effect.timeoutMs,
	)
}

export async function displayStatus(signal?: AbortSignal): Promise<DisplayStatus> {
	try {
		return await displayRequest("/status", { signal }, 3000)
	} catch (error) {
		return displayApplication<DisplayStatus>("offline", {
			error: error instanceof Error ? error.message : String(error),
		})
	}
}

export async function setDisplay(args: Record<string, unknown>, signal?: AbortSignal) {
	const effect = await displayApplication<DisplayRequestEffect>("prepare", { name: "display_set", args })
	return sendDisplayRequest(effect, signal)
}

export async function attention(args: Record<string, unknown>, signal?: AbortSignal) {
	const effect = await displayApplication<DisplayRequestEffect>("prepare", { name: "display_attention", args })
	const result = await sendDisplayRequest(effect, signal)
	const parameters = await displayApplication<Parameters<typeof prepareSpeech>[0] | null>("speech-input", {
		args,
		status: result,
	})
	if (!parameters) return result
	const input = await prepareSpeech(parameters, signal)
	let metadata: Record<string, unknown>
	try {
		metadata = await playSpeechOnDisplay({ text: parameters.input, ...input }, signal)
	} catch (cause) {
		const message = await displayApplication<string>("speech-error", {
			error: cause instanceof Error ? cause.message : String(cause),
		})
		throw new Error(message, { cause })
	}
	return displayApplication<DisplayStatus>("speech-result", { status: result, metadata })
}

export async function playSpeechOnDisplay(
	speech: SpeechPlayback,
	signal?: AbortSignal,
	options: SpeechGenerationOptions = {},
): Promise<Record<string, unknown>> {
	const status = await displayStatus(signal)
	if (!status.online) throw new Error("Phone display is offline")
	if (status.availability === "quiet") throw new Error("The phone is set to Quiet; speech was not played")
	const controller = new AbortController()
	const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
	const stream = speechAudio({ ...speechInput(speech), ...options }, combined)
	let metadata: Record<string, unknown> = {}
	const body = new ReadableStream<Uint8Array>({
		async pull(target) {
			try {
				const item = await stream.next()
				if (item.done) {
					metadata = item.value
					target.close()
				} else target.enqueue(item.value)
			} catch (error) {
				target.error(error)
			}
		},
		async cancel() {
			controller.abort()
			await stream.return({})
		},
	})
	try {
		await displayRequest(
			"/audio",
			{
				method: "POST",
				headers: { "content-type": "audio/L16", "x-sample-rate": "24000" },
				body,
				duplex: "half",
				signal: combined,
			} as RequestInit,
			900_000,
		)
		if (!Object.keys(metadata).length) throw new Error("Phone speech ended without a generation receipt")
		return { ...metadata, output: "phone" }
	} finally {
		controller.abort()
		await stream.return({})
	}
}

const linkPath = () => join(SHARED_DIR, "phone-display-link.json")
export async function requireDisplayToken(request: Request): Promise<void> {
	const config = await displayConfiguration()
	const expected = Buffer.from(`Bearer ${config.token}`)
	const supplied = Buffer.from(request.headers.get("authorization") ?? "")
	if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied))
		throw Object.assign(new Error("Phone authentication required"), { status: 401 })
}
export async function openDisplayChat(request: Request) {
	await requireDisplayToken(request)
	const body: unknown = await request.json()
	const link = JSON.parse(await readFile(linkPath(), "utf8")) as { link: string; id: string }
	if (!body || typeof body !== "object" || !("link_id" in body) || body.link_id !== link.link)
		throw Object.assign(new Error("This attention request is no longer current"), { status: 409 })
	if (!(await displayApplication<boolean>("chat-available", { id: link.id })))
		throw Object.assign(new Error("Conversation is unavailable"), { status: 404 })
	const url = "http://127.0.0.1:3000/app/chat?session=" + encodeURIComponent(link.id)
	const command = existsSync("/usr/bin/flatpak-spawn") ? "/usr/bin/flatpak-spawn" : "xdg-open"
	await promisify(execFile)(command, command.endsWith("flatpak-spawn") ? ["--host", "xdg-open", url] : [url], {
		timeout: 10000,
		maxBuffer: 4096,
	})
	return { ok: true }
}
