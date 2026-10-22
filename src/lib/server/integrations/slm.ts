import { currentUserId } from "../core/users"
import { GLOBAL_PLAYBOOK_USER_ID } from "../core/paths"
import { Agent } from "undici"
import { loadSettings } from "../core/settings"
import { withModelTemplates } from "../chat/model-templates"
import { acquireSlm } from "./slm-admission"

export const SLM_MODEL = "slm"

// A full-context prefill can outlast fetch's default header timeout.
const slmDispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0 })

export interface SlmOptions {
	prompt: string
	model?: string
	system_prompt?: string
	max_tokens?: number
	temperature?: number
	thinking?: boolean
}

export interface SlmResponse {
	model: string
	output: string
	finish_reason: string | null
	reasoning?: string
	usage?: { prompt_tokens: number; completion_tokens: number }
	elapsed_ms: number
}

/** Release idle router backends before a media worker acquires the host GPU locks. */
export async function releaseGpuForMedia(signal?: AbortSignal): Promise<void> {
	const url = process.env.INFERENCE_GPU_RELEASE_URL
	if (!url) return
	const response = await fetch(url, {
		method: "POST",
		signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(15_000)]),
	})
	if (!response.ok) throw new Error(`Could not release idle inference GPU backends (HTTP ${response.status})`)
}

/** Call the router alias through the ordinary OpenAI chat-completions contract. */
export async function callSlm(options: SlmOptions, signal?: AbortSignal): Promise<SlmResponse> {
	const release = await acquireSlm(currentUserId() === GLOBAL_PLAYBOOK_USER_ID, signal)
	try {
		return await callSlmRequest(options, signal)
	} finally {
		release()
	}
}
async function callSlmRequest(options: SlmOptions, signal?: AbortSignal): Promise<SlmResponse> {
	signal?.throwIfAborted()
	const { baseUrl, apiKey } = await slmConnection()
	const messages = [
		...(options.system_prompt !== undefined ? [{ role: "system", content: options.system_prompt }] : []),
		{ role: "user", content: options.prompt },
	]
	const started = performance.now()
	const request: RequestInit & { dispatcher: Agent } = {
		method: "POST",
		headers: { "content-type": "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
		body: JSON.stringify(
			withModelTemplates({
				model: options.model ?? SLM_MODEL,
				messages,
				stream: false,
				...(options.max_tokens !== undefined ? { max_tokens: options.max_tokens } : {}),
				...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
				...(options.thinking !== undefined
					? { chat_template_kwargs: { enable_thinking: options.thinking } }
					: {}),
			}),
		),
		signal,
		dispatcher: slmDispatcher,
	}
	const response = await fetch(`${baseUrl}/chat/completions`, request)
	const body = await response.text()
	if (!response.ok) throw new Error(`SLM router HTTP ${response.status}: ${body.slice(0, 500)}`)
	const data = JSON.parse(body) as {
		model?: string
		choices?: {
			message?: { content?: unknown; reasoning_content?: unknown; reasoning?: unknown }
			finish_reason?: string | null
		}[]
		usage?: { prompt_tokens: number; completion_tokens: number }
	}
	const choice = data.choices?.[0]
	if (!choice?.message || (choice.message.content != null && typeof choice.message.content !== "string"))
		throw new Error("Invalid SLM chat-completions response")
	const reasoning = choice.message.reasoning_content ?? choice.message.reasoning
	return {
		model: data.model ?? options.model ?? SLM_MODEL,
		output: choice.message.content ?? "",
		finish_reason: choice.finish_reason ?? null,
		...(typeof reasoning === "string" ? { reasoning } : {}),
		...(data.usage ? { usage: data.usage } : {}),
		elapsed_ms: performance.now() - started,
	}
}

export async function slmConnection(): Promise<{ baseUrl: string; apiKey: string }> {
	const settings = await loadSettings()
	return {
		baseUrl: (process.env.SLM_BASE_URL ?? settings.llmBaseUrl ?? "http://127.0.0.1:8080/v1").replace(/\/$/, ""),
		apiKey: process.env.SLM_API_KEY ?? settings.llmApiKey,
	}
}
