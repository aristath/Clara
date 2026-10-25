import { randomUUID, timingSafeEqual } from "node:crypto"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { existsSync } from "node:fs"
import { writeAtomicFile } from "../files/atomic"
import { chatStore } from "../chat/file-store"
import { DEFAULT_USER_ID, runWithUserContext } from "../core/users"
import { sessionIsPrivate } from "../chat/privacy"
import { createReadStream } from "node:fs"
import { readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { SHARED_DIR } from "../core/paths"
import { getAsset, getAssetLocalPath } from "../chat/assets"
import { prepareSpeech, speechAudio } from "../integrations/tts"
import { speechInput, type SpeechPlayback } from "@clara/shared/speech"
import type { SpeechGenerationOptions } from "../tools/speech-parameters"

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
async function request(path: string, init: RequestInit = {}, timeout = 15_000) {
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
export async function displayStatus(signal?: AbortSignal): Promise<DisplayStatus> {
	try {
		return await request("/status", { signal }, 3000)
	} catch (error) {
		return {
			online: false,
			mode: "unknown",
			expression: "unknown",
			text: "",
			availability: "quiet",
			brightness: 0,
			attention: null,
			audio_playing: false,
			error: error instanceof Error ? error.message : String(error),
		}
	}
}
export async function setDisplay(args: Record<string, unknown>, signal?: AbortSignal) {
	const allowed = ["mode", "expression", "text", "asset_id", "brightness"]
	for (const name of Object.keys(args))
		if (!allowed.includes(name)) throw new Error(`Unknown display property: ${name}`)
	const mode = args.mode ?? (args.asset_id ? "media" : "face")
	if (typeof mode !== "string" || !["face", "media", "text", "rest", "gallery"].includes(mode))
		throw new Error("mode must be face, media, text, rest or gallery")
	const expression = args.expression ?? "calm"
	if (!DISPLAY_EXPRESSIONS.includes(expression as (typeof DISPLAY_EXPRESSIONS)[number]))
		throw new Error("Unknown display expression")
	if (args.text !== undefined && typeof args.text !== "string") throw new Error("text must be a string")
	if (
		args.brightness !== undefined &&
		(typeof args.brightness !== "number" ||
			!Number.isFinite(args.brightness) ||
			args.brightness < 0 ||
			args.brightness > 1)
	)
		throw new Error("brightness must be between 0 and 1")
	const command: Record<string, unknown> = {
		mode,
		expression,
		text: args.text ?? "",
		...(args.brightness === undefined ? {} : { brightness: args.brightness }),
	}
	if (mode !== "media")
		return request("/display", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(command),
			signal,
		})
	if (typeof args.asset_id !== "string") throw new Error("media mode requires an asset_id from the media library")
	const asset = getAsset(args.asset_id)
	if (!asset || !/^(image|video)\//.test(asset.mimeType)) throw new Error("Choose an accessible image or video asset")
	const path = getAssetLocalPath(asset.id)
	const info = await stat(path)
	const metadata = { ...command, mime: asset.mimeType, nsfw: asset.nsfw === true, asset_id: asset.id }
	return request(
		"/display",
		{
			method: "POST",
			headers: {
				"content-type": asset.mimeType,
				"content-length": String(info.size),
				"x-clara-display": Buffer.from(JSON.stringify(metadata)).toString("base64"),
			},
			body: createReadStream(path) as unknown as BodyInit,
			duplex: "half",
			signal,
		} as RequestInit,
		120_000,
	)
}
export async function attention(args: Record<string, unknown>, signal?: AbortSignal) {
	const message = args.message ?? ""
	if (typeof message !== "string") throw new Error("message must be a string")
	for (const name of ["light", "vibrate", "sound"])
		if (args[name] !== undefined && typeof args[name] !== "boolean") throw new Error(`${name} must be a boolean`)
	if (args.speak !== undefined && typeof args.speak !== "boolean") throw new Error("speak must be a boolean")
	if (args.instructions !== undefined && typeof args.instructions !== "string")
		throw new Error("instructions must be a string")
	// No chat content is copied into the screen. Only this deliberately supplied message is sent.
	const link = prepareDisplayLink(args.chat_id)
	const result = await request("/attention", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			message,
			light: args.light ?? true,
			vibrate: args.vibrate ?? false,
			sound: args.sound ?? true,
			...(link ? { link_id: link } : {}),
		}),
		signal,
	})
	if (args.speak === true && message.trim() && result.availability !== "quiet") {
		const input = await prepareSpeech(
			{
				input: message,
				mode: "custom",
				language: "English",
				...(typeof args.instructions === "string" ? { instructions: args.instructions } : {}),
			},
			signal,
		)
		let metadata: Record<string, unknown>
		try {
			metadata = await playSpeechOnDisplay({ text: message, ...input }, signal)
		} catch (cause) {
			throw new Error(
				"Attention was already shown, but speech failed. Inspect display_status before repeating: " +
					(cause instanceof Error ? cause.message : String(cause)),
				{ cause },
			)
		}
		return { ...result, speech: { played: true, ...metadata } }
	}
	return result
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
		await request(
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
function prepareDisplayLink(id: unknown): string | null {
	if (id === undefined || id === "") return null
	if (typeof id !== "string") throw new Error("chat_id must be a saved public conversation ID")
	const session = runWithUserContext(DEFAULT_USER_ID, () => chatStore().session(id))
	if (
		!session ||
		session.archived_at ||
		sessionIsPrivate(session) ||
		(session.meta && (JSON.parse(session.meta) as { system?: unknown }).system)
	)
		throw new Error(
			"Choose an active public conversation from the primary profile; private thinking cannot be opened on the phone",
		)
	const link = randomUUID()
	writeAtomicFile(linkPath(), JSON.stringify({ link, id }))
	return link
}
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
	const session = runWithUserContext(DEFAULT_USER_ID, () => chatStore().session(link.id))
	if (
		!session ||
		session.archived_at ||
		sessionIsPrivate(session) ||
		(session.meta && (JSON.parse(session.meta) as { system?: unknown }).system)
	)
		throw Object.assign(new Error("Conversation is unavailable"), { status: 404 })
	const url = "http://127.0.0.1:3000/app/chat?session=" + encodeURIComponent(link.id)
	const command = existsSync("/usr/bin/flatpak-spawn") ? "/usr/bin/flatpak-spawn" : "xdg-open"
	await promisify(execFile)(command, command.endsWith("flatpak-spawn") ? ["--host", "xdg-open", url] : [url], {
		timeout: 10000,
		maxBuffer: 4096,
	})
	return { ok: true }
}
