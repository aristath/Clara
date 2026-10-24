import type { SpeechGenerationOptions } from "../tools/speech-parameters"

export interface SpeechInput extends SpeechGenerationOptions {
	input: string
	mode: "custom" | "design" | "clone"
	language: string
	voice?: string
	instructions?: string
	voice_description?: string
	reference_audio?: string
	reference_text?: string
	x_vector_only_mode?: boolean
	voice_clone_prompt?: Record<string, unknown>
}

function baseUrl(): string {
	return (process.env.TTS_BASE_URL ?? "http://127.0.0.1:8898").replace(/\/$/, "")
}

export async function createSpeechClonePrompt(
	input: Pick<SpeechInput, "reference_audio" | "reference_text" | "x_vector_only_mode">,
	signal?: AbortSignal,
): Promise<Buffer> {
	const response = await fetch(`${baseUrl()}/v1/voice-clone-prompt`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(input),
		signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(600_000)]) : AbortSignal.timeout(600_000),
	})
	if (!response.ok)
		throw new Error(`Speech clone prompt HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`)
	if (!response.headers.get("content-type")?.startsWith("application/json"))
		throw new Error("Unexpected clone prompt format")
	const reader = response.body?.getReader()
	if (!reader) throw new Error("Missing clone prompt")
	const chunks: Uint8Array[] = []
	let size = 0
	try {
		for (;;) {
			const { value, done } = await reader.read()
			if (done) break
			size += value.length
			if (size > 1024 * 1024) throw new Error("Clone prompt exceeds 1 MiB")
			chunks.push(value)
		}
	} finally {
		await reader.cancel()
	}
	return Buffer.concat(chunks)
}

export async function speechVoices(signal?: AbortSignal): Promise<unknown> {
	const response = await fetch(`${baseUrl()}/v1/voices`, {
		signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
	})
	if (!response.ok) throw new Error(`Speech backend HTTP ${response.status}`)
	return response.json()
}

/** A single submission; never automatically retry an expensive generation. */
export async function* speechAudio(
	input: SpeechInput,
	signal?: AbortSignal,
): AsyncGenerator<Buffer, Record<string, unknown>> {
	const timeout = Number(process.env.TTS_TIMEOUT_MS ?? 900_000)
	if (!Number.isInteger(timeout) || timeout < 1 || timeout > 900_000)
		throw new Error("TTS_TIMEOUT_MS must be an integer from 1 to 900000")
	const deadline = AbortSignal.timeout(timeout)
	const combined = signal ? AbortSignal.any([signal, deadline]) : deadline
	combined.throwIfAborted()
	const response = await fetch(`${baseUrl()}/v1/audio/speech/stream`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(input),
		signal: combined,
	})
	if (!response.ok)
		throw new Error(`Speech backend HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`)
	if (!response.headers.get("content-type")?.startsWith("application/x-ndjson"))
		throw new Error("Speech backend returned an unexpected audio format")
	const reader = response.body?.getReader()
	if (!reader) throw new Error("Speech backend returned no audio")
	let size = 0
	let pending = ""
	let metadata: Record<string, unknown> | undefined
	const decoder = new TextDecoder("utf-8", { fatal: true })
	function line(text: string) {
		if (!text.trim()) return
		if (text.length > 64 * 1024) throw new Error("Speech event exceeds 64 KiB")
		if (metadata) throw new Error("Speech stream continued after completion")
		const item = JSON.parse(text) as {
			type?: string
			error?: unknown
			pcm?: unknown
			metadata?: Record<string, unknown>
		}
		if (item.type === "error") throw new Error(`CPU speech failed: ${String(item.error).slice(0, 500)}`)
		if (item.type === "done") {
			if (item.metadata?.device !== "cpu" || item.metadata.sample_rate !== 24000)
				throw new Error("Invalid speech completion metadata")
			metadata = item.metadata
			return
		}
		if (
			item.type !== "audio" ||
			typeof item.pcm !== "string" ||
			!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(item.pcm)
		)
			throw new Error("Invalid speech audio event")
		const pcm = Buffer.from(item.pcm, "base64")
		size += pcm.length
		if (size > 32 * 1024 * 1024 - 44) throw new Error("Speech backend audio exceeds 32 MiB")
		return pcm
	}
	try {
		for (;;) {
			const { value, done } = await reader.read()
			if (done) break
			pending += decoder.decode(value, { stream: true })
			let newline: number
			while ((newline = pending.indexOf("\n")) >= 0) {
				const pcm = line(pending.slice(0, newline))
				if (pcm) yield pcm
				pending = pending.slice(newline + 1)
			}
			if (pending.length > 64 * 1024) throw new Error("Speech event exceeds 64 KiB")
		}
		pending += decoder.decode()
		if (pending.trim()) {
			const pcm = line(pending)
			if (pcm) yield pcm
		}
	} finally {
		await reader.cancel()
	}
	if (!metadata || !size || size % 2) throw new Error("Speech stream ended without complete audio and receipt")
	return metadata
}

export interface SpeechRecipe {
	format: "clara-speech-v1"
	input: SpeechInput
	identity: Record<string, unknown>
}

export async function prepareSpeech(input: SpeechInput, signal?: AbortSignal): Promise<SpeechRecipe> {
	const response = await fetch(`${baseUrl()}/v1/audio/speech/prepare`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(input),
		signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
	})
	if (!response.ok)
		throw new Error(`Speech preparation HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`)
	const prepared = (await response.json()) as Omit<SpeechRecipe, "format">
	if (!prepared.input || !Number.isInteger(prepared.input.seed) || !prepared.identity?.revision)
		throw new Error("Invalid speech preparation")
	return { format: "clara-speech-v1", ...prepared }
}
