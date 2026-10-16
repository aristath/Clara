export interface HiggsSpeechInput {
	input: string
	emotion?: string
	style?: string
	prosody?: string[]
	reference_audio?: string
	reference_text?: string
	reference_codes?: number[][]
	use_default_reference?: boolean
	temperature?: number
	top_p?: number
	top_k?: number
	max_new_tokens?: number
	seed?: number
}
export interface HiggsSpeechOutput {
	audio: Buffer
	metadata: Record<string, unknown>
}

function baseUrl(): string {
	return (process.env.TTS_BASE_URL ?? "http://127.0.0.1:8893").replace(/\/$/, "")
}

export async function higgsSpeechInfo(signal?: AbortSignal): Promise<unknown> {
	const response = await fetch(`${baseUrl()}/v1/higgs/info`, {
		signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
	})
	if (!response.ok) throw new Error(`Higgs metadata HTTP ${response.status}`)
	return response.json()
}

/** A single submission; never automatically retry an expensive generation. */
export async function generateHiggsSpeech(input: HiggsSpeechInput, signal?: AbortSignal): Promise<HiggsSpeechOutput> {
	const timeout = Number(process.env.TTS_TIMEOUT_MS ?? 900_000)
	if (!Number.isInteger(timeout) || timeout < 1 || timeout > 900_000)
		throw new Error("TTS_TIMEOUT_MS must be an integer from 1 to 900000")
	const deadline = AbortSignal.timeout(timeout)
	const combined = signal ? AbortSignal.any([signal, deadline]) : deadline
	combined.throwIfAborted()
	const response = await fetch(`${baseUrl()}/v1/audio/speech`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(input),
		signal: combined,
	})
	if (!response.ok)
		throw new Error(`Speech backend HTTP ${response.status}: ${(await response.text()).slice(0, 500)}`)
	if (!response.headers.get("content-type")?.startsWith("audio/wav"))
		throw new Error("Speech backend returned an unexpected audio format")
	const reader = response.body?.getReader()
	if (!reader) throw new Error("Speech backend returned no audio")
	const chunks: Uint8Array[] = []
	let size = 0
	try {
		for (;;) {
			const { value, done } = await reader.read()
			if (done) break
			size += value.byteLength
			if (size > 32 * 1024 * 1024) throw new Error("Speech backend audio exceeds 32 MiB")
			chunks.push(value)
		}
	} finally {
		await reader.cancel()
	}
	const buffer = Buffer.concat(chunks)
	if (buffer.length < 44 || buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE")
		throw new Error("Speech backend returned invalid WAV bytes")
	const metadata = JSON.parse(response.headers.get("x-tts-metadata") ?? "{}") as Record<string, unknown>
	return { audio: buffer, metadata }
}
