export const SLM_MODEL = "qwen3.5-2b-mtp"

export interface SlmOptions {
	prompt: string
	system_prompt?: string
	output_type?: "text" | "json"
	json_schema?: Record<string, unknown>
	max_tokens?: number
	temperature?: number
}

export interface SlmResponse {
	model: string
	output: string | Record<string, unknown>
	usage: { prompt_tokens: number; completion_tokens: number }
	elapsed_ms: number
}

/** Release an idle resident judge before another Clara tool uses the B60. */
export async function releaseSlmForMedia(signal?: AbortSignal): Promise<void> {
	if (!process.env.SLM_BASE_URL) return
	const response = await fetch(`${process.env.SLM_BASE_URL.replace(/\/$/, "")}/release`, {
		method: "POST",
		signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(15_000)]),
	})
	if (!response.ok) throw new Error(`Could not release SLM GPU residency (HTTP ${response.status})`)
	const state = (await response.json()) as { resident?: unknown }
	if (state.resident !== false) throw new Error("SLM did not confirm GPU release")
}

/** A stateless local inference call, with no tools, chat history, or automatic retry. */
export async function callSlm(options: SlmOptions, signal?: AbortSignal): Promise<SlmResponse> {
	signal?.throwIfAborted()
	const response = await fetch(
		`${(process.env.SLM_BASE_URL ?? "http://127.0.0.1:8897").replace(/\/$/, "")}/generate`,
		{
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(options),
			signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(120_000)]),
		},
	)
	const reader = response.body?.getReader()
	if (!reader) throw new Error("Missing SLM response")
	const chunks: Uint8Array[] = []
	let size = 0
	try {
		for (;;) {
			const { value, done } = await reader.read()
			if (done) break
			size += value.byteLength
			if (size > 256 * 1024) throw new Error("SLM response exceeds 256 KiB")
			chunks.push(value)
		}
	} finally {
		await reader.cancel()
	}
	if (!response.ok) {
		if (response.status === 409) throw new Error("SLM or B60 is busy. Wait before trying again.")
		throw new Error(`SLM backend HTTP ${response.status}: ${Buffer.concat(chunks).toString("utf8").slice(0, 500)}`)
	}
	const data = JSON.parse(Buffer.concat(chunks).toString("utf8")) as SlmResponse
	const json = (options.output_type ?? "json") === "json"
	if (
		data?.model !== SLM_MODEL ||
		(json
			? !data.output || typeof data.output !== "object" || Array.isArray(data.output)
			: typeof data.output !== "string" || !data.output.trim()) ||
		!Number.isSafeInteger(data.usage?.prompt_tokens) ||
		data.usage.prompt_tokens < 0 ||
		!Number.isSafeInteger(data.usage?.completion_tokens) ||
		data.usage.completion_tokens < 1 ||
		!Number.isFinite(data.elapsed_ms) ||
		data.elapsed_ms < 0
	)
		throw new Error("Invalid SLM response")
	return data
}
