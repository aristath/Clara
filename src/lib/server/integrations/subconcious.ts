import runtime from "../core/runtime-config.ts"
import type OpenAI from "openai"
import { createChatCompletion, createLLMClient } from "./llm"
import { loadSettings } from "../core/settings"
import { trackSubconciousInference } from "./subconcious-activity"

export const SUBCONCIOUS_MODEL = "subconcious"

export interface SubconciousOptions {
	prompt: string
	model?: string
	system_prompt?: string
	max_tokens?: number
	temperature?: number
	thinking?: boolean
}

export interface SubconciousResponse {
	model: string
	output: string
	finish_reason: string | null
	reasoning?: string
	usage?: { prompt_tokens: number; completion_tokens: number }
	elapsed_ms: number
}

/** Release idle router backends before a media worker acquires the host GPU locks. */
export async function releaseGpuForMedia(signal?: AbortSignal): Promise<void> {
	const url = runtime.services.inferenceGpuReleaseUrl
	if (!url) return
	const response = await fetch(url, {
		method: "POST",
		signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(15_000)]),
	})
	if (!response.ok) throw new Error(`Could not release idle inference GPU backends (HTTP ${response.status})`)
}

/** Call the router alias through the ordinary OpenAI chat-completions contract. */
export async function callSubconcious(options: SubconciousOptions, signal?: AbortSignal): Promise<SubconciousResponse> {
	const release = trackSubconciousInference()
	try {
		return await callSubconciousRequest(options, signal)
	} finally {
		release()
	}
}
async function callSubconciousRequest(options: SubconciousOptions, signal?: AbortSignal): Promise<SubconciousResponse> {
	signal?.throwIfAborted()
	const { baseUrl, apiKey } = await subconciousConnection()
	const messages = [
		...(options.system_prompt !== undefined ? [{ role: "system", content: options.system_prompt }] : []),
		{ role: "user", content: options.prompt },
	]
	const started = performance.now()
	const request: OpenAI.Chat.ChatCompletionCreateParamsNonStreaming = {
		model: options.model ?? SUBCONCIOUS_MODEL,
		messages: messages as OpenAI.Chat.ChatCompletionMessageParam[],
		stream: false,
		...(options.max_tokens !== undefined ? { max_tokens: options.max_tokens } : {}),
		...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
		...(options.thinking !== undefined ? { chat_template_kwargs: { enable_thinking: options.thinking } } : {}),
	}
	let data: OpenAI.Chat.ChatCompletion
	try {
		data = await createChatCompletion(
			{ ...createLLMClient(baseUrl, apiKey, "background"), idleTimeoutMs: 0 },
			request,
			{ signal, maxRetries: 0 },
		)
	} catch (error) {
		const failure = error as { status?: number; body?: string }
		if (failure.status)
			throw new Error(`subconscious model router HTTP ${failure.status}: ${(failure.body ?? "").slice(0, 500)}`, {
				cause: error,
			})
		throw error
	}

	const choice = data.choices?.[0]
	if (!choice?.message || (choice.message.content != null && typeof choice.message.content !== "string"))
		throw new Error("Invalid subconscious model chat-completions response")
	const raw = choice.message as typeof choice.message & { reasoning_content?: unknown; reasoning?: unknown }
	const reasoning = raw.reasoning_content ?? raw.reasoning
	return {
		model: data.model ?? options.model ?? SUBCONCIOUS_MODEL,
		output: choice.message.content ?? "",
		finish_reason: choice.finish_reason ?? null,
		...(typeof reasoning === "string" ? { reasoning } : {}),
		...(data.usage ? { usage: data.usage } : {}),
		elapsed_ms: performance.now() - started,
	}
}

export async function subconciousConnection(): Promise<{ baseUrl: string; apiKey: string }> {
	const settings = await loadSettings()
	return {
		baseUrl: (settings.llmBaseUrl ?? "http://127.0.0.1:8080/v1").replace(/\/$/, ""),
		apiKey: settings.llmApiKey,
	}
}
