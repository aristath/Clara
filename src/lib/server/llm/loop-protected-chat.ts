import type OpenAI from "openai"
import { reasoningDelta } from "./chat-deltas"
import { createLLMOutputLoopGuard, LLMOutputLoopError, type LoopGuardConfig } from "./repetition-guard"
import { normalizeToolCallHistory } from "./tool-call-history"
import { fallbackSystemMessages, rejectsSystemMessages } from "./system-message-fallback"

type ChatChunk = OpenAI.Chat.ChatCompletionChunk

type LoopGuardAction = "heal" | "log"

export interface LoopProtectedChatOptions {
	/** Called with the final normalized body immediately before every actual model request/retry. */
	onRequest?: (request: OpenAI.Chat.ChatCompletionCreateParamsStreaming) => void | Promise<void>
	signal?: AbortSignal
	requestHeaders?: Record<string, string>
	loopGuard?: Partial<LoopGuardConfig> | false
	maxRetries?: number
	action?: LoopGuardAction
	rateLimit?: {
		maxRetries?: number
		sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
	}
	// Single event object (not positional args) so each consumer destructures only the
	// fields it needs — e.g. a handler that only cares about `willRetry` need not name `error`.
	onLoopDetected?: (event: { error: LLMOutputLoopError; attempt: number; willRetry: boolean }) => void | Promise<void>
	/** Only real action outcomes may extend the clean request during a retry. */
	retryObservations?: () => Promise<OpenAI.Chat.ChatCompletionMessageParam[]>
	/** Select the clean history and retained action observations together before a retry. */
	retryMessages?: (observations: OpenAI.Chat.ChatCompletionMessageParam[]) => OpenAI.Chat.ChatCompletionMessageParam[]
}

const DEFAULT_MAX_RETRIES = 30
const DEFAULT_ACTION = "heal"
const DEFAULT_RATE_LIMIT_RETRIES = 8
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 65_000

export async function* streamLoopProtectedChatCompletion(
	client: OpenAI,
	params: OpenAI.Chat.ChatCompletionCreateParamsStreaming,
	options: LoopProtectedChatOptions = {},
): AsyncGenerator<ChatChunk> {
	const action = options.action ?? DEFAULT_ACTION
	const maxRetries = Math.max(0, Math.floor(options.maxRetries ?? DEFAULT_MAX_RETRIES))
	const original = normalizeChatRequest(params)
	let request = normalizeChatRequest(original)
	let systemFallbackUsed = false

	for (let attempt = 0; ; ) {
		options.signal?.throwIfAborted()
		let receivedOutput = false
		const requestAbort = new AbortController()
		const parentSignal = options.signal
		const abortFromParent = () => requestAbort.abort(parentSignal?.reason)
		if (parentSignal?.aborted) requestAbort.abort(parentSignal.reason)
		else parentSignal?.addEventListener("abort", abortFromParent, { once: true })

		const choices = new Map<number, ChoiceState>()
		// Held in an object so the `detect` closure mutates a property rather than
		// an outer `let`; the latter defeats TypeScript's control-flow narrowing of
		// the variable at the throw sites below.
		const loop: { error: LLMOutputLoopError | null } = { error: null }

		const detect = (fast = false) => {
			if (loop.error) return
			const hit = scanChoices(choices, fast ? 4096 : undefined)
			if (!hit) return
			loop.error = new LLMOutputLoopError({
				period: hit.period,
				repeats: hit.repeats,
				snippet: hit.snippet,
			})
			if (action === "log") {
				console.warn(loop.error.message)
				return
			}
			requestAbort.abort(loop.error)
		}

		const firstGuard = createLLMOutputLoopGuard(options.loopGuard)
		const intervalMs = firstGuard?.checkIntervalMs ?? 0
		const timer = intervalMs > 0 ? setInterval(() => detect(), intervalMs) : null

		try {
			const stream = await createChatCompletionStreamWithRateLimitRetry(client, request, {
				signal: requestAbort.signal,
				rateLimit: options.rateLimit,
				onRequest: options.onRequest,
				requestHeaders: options.requestHeaders,
			})
			for await (const chunk of stream) {
				receivedOutput = true
				feedChoices(choices, chunk, options.loopGuard)
				// Catch short bursts before publishing their chunk; retain the full periodic scan.
				detect(intervalMs > 0)
				if (loop.error && action !== "log") throw loop.error
				yield chunk
			}
			// The SDK can end its iterator silently when the caller aborts.
			// Preserve cancellation instead of reporting an empty successful response.
			parentSignal?.throwIfAborted()
			detect()
			if (loop.error && action !== "log") throw loop.error
			return
		} catch (err) {
			if (!loop.error) {
				const fallback =
					!receivedOutput && !systemFallbackUsed && !parentSignal?.aborted && rejectsSystemMessages(err)
						? fallbackSystemMessages(request.messages)
						: null
				if (!fallback) throw err
				systemFallbackUsed = true
				request.messages = fallback
				continue
			}
			if (action === "log") throw err
			const willRetry = attempt < maxRetries
			await options.onLoopDetected?.({ error: loop.error, attempt, willRetry })
			if (!willRetry) throw loop.error
			request = normalizeChatRequest(original)
			const observations = (await options.retryObservations?.()) ?? []
			request.messages = options.retryMessages
				? normalizeToolCallHistory(
						options.retryMessages(observations).map((message) => structuredClone(message)),
					)
				: [...request.messages, ...observations]
			// An explicitly fixed seed must not replay the same failed sample forever.
			if (typeof original.seed === "number") request.seed = (original.seed + attempt + 1) % 2147483647
			if (systemFallbackUsed) request.messages = fallbackSystemMessages(request.messages) ?? request.messages
			attempt++
			await new Promise<void>((resolve) => setImmediate(resolve))
			continue
		} finally {
			if (timer) clearInterval(timer)
			parentSignal?.removeEventListener("abort", abortFromParent)
		}
	}
}

async function createChatCompletionStreamWithRateLimitRetry(
	client: OpenAI,
	request: OpenAI.Chat.ChatCompletionCreateParamsStreaming,
	options: Pick<LoopProtectedChatOptions, "rateLimit" | "signal" | "onRequest" | "requestHeaders">,
) {
	const maxRetries = Math.max(0, Math.floor(options.rateLimit?.maxRetries ?? DEFAULT_RATE_LIMIT_RETRIES))
	const sleep = options.rateLimit?.sleep ?? abortableSleep
	let attempt = 0
	for (;;) {
		try {
			await options.onRequest?.(request)
			// The OpenAI SDK retries 429s with a sub-second generic backoff. Token-per-minute
			// buckets need a minute-window cooldown, so Clara owns these retries explicitly.
			return await client.chat.completions.create(
				{ ...request },
				{
					signal: options.signal,
					maxRetries: 0,
					...(options.requestHeaders ? { headers: options.requestHeaders } : {}),
				},
			)
		} catch (err) {
			if (!isRateLimitError(err) || attempt >= maxRetries) throw err
			const delayMs = rateLimitRetryDelayMs(err, attempt)
			await sleep(delayMs, options.signal)
			attempt++
		}
	}
}

function isRateLimitError(err: unknown): boolean {
	return typeof err === "object" && err !== null && (err as { status?: unknown }).status === 429
}

function rateLimitRetryDelayMs(err: unknown, attempt: number): number {
	const headers = (err as { headers?: unknown })?.headers
	const retryAfterMs = headerNumber(headers, "retry-after-ms")
	if (retryAfterMs !== null && retryAfterMs >= 0) return retryAfterMs

	const retryAfter = headerValue(headers, "retry-after")
	if (retryAfter) {
		const seconds = Number.parseFloat(retryAfter)
		if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000
		const dateMs = Date.parse(retryAfter)
		if (Number.isFinite(dateMs)) return Math.max(0, dateMs - Date.now())
	}

	const remainingMinuteTokens = headerNumber(headers, "x-ratelimit-remaining-tokens-minute")
	const tokenMinuteLimit = headerNumber(headers, "x-ratelimit-limit-tokens-minute")
	if (remainingMinuteTokens === 0 || tokenMinuteLimit !== null) return DEFAULT_RATE_LIMIT_COOLDOWN_MS

	return Math.min(DEFAULT_RATE_LIMIT_COOLDOWN_MS, 5000 * 2 ** attempt)
}

function headerNumber(headers: unknown, name: string): number | null {
	const value = headerValue(headers, name)
	if (!value) return null
	const parsed = Number.parseFloat(value)
	return Number.isFinite(parsed) ? parsed : null
}

function headerValue(headers: unknown, name: string): string | null {
	if (!headers) return null
	if (typeof (headers as { get?: unknown }).get === "function") {
		const value = (headers as { get: (key: string) => unknown }).get(name)
		return typeof value === "string" ? value : null
	}
	if (typeof headers === "object" && headers !== null) {
		const lowerName = name.toLowerCase()
		for (const [key, value] of Object.entries(headers)) {
			if (key.toLowerCase() !== lowerName) continue
			return typeof value === "string" ? value : String(value)
		}
	}
	return null
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (ms <= 0) return Promise.resolve()
	if (signal?.aborted) return Promise.reject(abortReasonError(signal))
	return new Promise((resolve, reject) => {
		const cleanup = () => signal?.removeEventListener("abort", onAbort)
		const timer = setTimeout(() => {
			cleanup()
			resolve()
		}, ms)
		const onAbort = () => {
			clearTimeout(timer)
			cleanup()
			reject(signal ? abortReasonError(signal) : new Error("Sleep aborted"))
		}
		signal?.addEventListener("abort", onAbort, { once: true })
	})
}

function abortReasonError(signal: AbortSignal): Error {
	return signal.reason instanceof Error ? signal.reason : new Error("Sleep aborted")
}

export async function createLoopProtectedChatCompletion(
	client: OpenAI,
	params: OpenAI.Chat.ChatCompletionCreateParamsNonStreaming,
	options: LoopProtectedChatOptions = {},
): Promise<OpenAI.Chat.ChatCompletion> {
	let content = ""
	for await (const chunk of streamLoopProtectedChatCompletion(
		client,
		{
			...params,
			stream: true,
		},
		{
			...options,
			onLoopDetected: async (event) => {
				content = ""
				await options.onLoopDetected?.(event)
			},
		},
	)) {
		for (const choice of chunk.choices) {
			const delta = choice.delta
			if (delta?.content) content += delta.content
		}
	}
	return {
		id: "loop-protected",
		object: "chat.completion",
		created: Math.floor(Date.now() / 1000),
		model: params.model,
		choices: [
			{
				index: 0,
				message: {
					role: "assistant",
					content,
					refusal: null,
				},
				finish_reason: "stop",
				logprobs: null,
			},
		],
	}
}

class ChoiceState {
	private readonly guard
	private detTotal = 0

	constructor(config: Partial<LoopGuardConfig> | false | undefined) {
		this.guard = createLLMOutputLoopGuard(config)
	}

	appendTracked(text: string) {
		if (!text || !this.guard) return
		const bytes = Buffer.from(text)
		this.guard.append(text)
		this.detTotal += bytes.length
	}

	appendUntracked(text: string) {
		if (!text || !this.guard) return
		this.guard.append(text)
		this.detTotal += Buffer.byteLength(text)
	}

	scan(windowBytes?: number) {
		return this.guard?.scan(windowBytes) ?? null
	}
}

export function normalizeChatRequest(
	params: OpenAI.Chat.ChatCompletionCreateParamsStreaming,
): OpenAI.Chat.ChatCompletionCreateParamsStreaming {
	return {
		...params,
		messages: normalizeToolCallHistory(params.messages.map((message) => structuredClone(message))),
		stream: true,
	}
}

function feedChoices(
	choices: Map<number, ChoiceState>,
	chunk: ChatChunk,
	config: Partial<LoopGuardConfig> | false | undefined,
) {
	for (const choice of chunk.choices) {
		const index = choice.index ?? 0
		let state = choices.get(index)
		if (!state) {
			state = new ChoiceState(config)
			choices.set(index, state)
		}
		const delta = choice.delta
		const reasoning = reasoningDelta(delta)
		if (reasoning) state.appendTracked(reasoning)
		if (delta?.content) state.appendTracked(delta.content)
		if (delta?.tool_calls) state.appendUntracked(JSON.stringify(delta.tool_calls))
	}
}

function scanChoices(choices: Map<number, ChoiceState>, windowBytes?: number) {
	const indices = [...choices.keys()].sort((a, b) => a - b)
	for (const index of indices) {
		const detection = choices.get(index)?.scan(windowBytes)
		if (detection) return { index, ...detection }
	}
	return null
}
