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
}

const DEFAULT_MAX_RETRIES = envInt("CLARA_LOOP_GUARD_MAX_RETRIES", 10)
const DEFAULT_ACTION = envAction(process.env.CLARA_LOOP_GUARD_ACTION)
const DEFAULT_RATE_LIMIT_RETRIES = envInt("CLARA_LLM_RATE_LIMIT_MAX_RETRIES", 8)
const DEFAULT_RATE_LIMIT_COOLDOWN_MS = envInt("CLARA_LLM_RATE_LIMIT_COOLDOWN_MS", 65_000)

function envInt(name: string, fallback: number): number {
	const raw = process.env[name]
	if (!raw) return fallback
	const parsed = Number.parseInt(raw, 10)
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback
}

function envAction(raw: string | undefined): LoopGuardAction {
	return raw === "log" || raw === "heal" ? raw : "heal"
}

export async function* streamLoopProtectedChatCompletion(
	client: OpenAI,
	params: OpenAI.Chat.ChatCompletionCreateParamsStreaming,
	options: LoopProtectedChatOptions = {},
): AsyncGenerator<ChatChunk> {
	const action = options.action ?? DEFAULT_ACTION
	const maxRetries = Math.max(0, Math.floor(options.maxRetries ?? DEFAULT_MAX_RETRIES))
	const request = normalizeChatRequest(params)
	let systemFallbackUsed = false

	for (let attempt = 0; ; ) {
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

		const detect = () => {
			if (loop.error) return
			const hit = scanChoices(choices)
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
		const timer = intervalMs > 0 ? setInterval(detect, intervalMs) : null

		try {
			const stream = await createChatCompletionStreamWithRateLimitRetry(client, request, {
				signal: requestAbort.signal,
				rateLimit: options.rateLimit,
				onRequest: options.onRequest,
			})
			for await (const chunk of stream) {
				receivedOutput = true
				feedChoices(choices, chunk, options.loopGuard)
				if (intervalMs === 0) detect()
				if (loop.error && action !== "log") throw loop.error
				yield chunk
			}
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
			const recoveryStage = attempt >= 2 && attempt === maxRetries - 1 ? 2 : Math.min(attempt, 1)
			injectCorrective(request, recoveryStage)
			if (systemFallbackUsed) request.messages = fallbackSystemMessages(request.messages) ?? request.messages
			attempt++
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
	options: Pick<LoopProtectedChatOptions, "rateLimit" | "signal" | "onRequest">,
) {
	const maxRetries = Math.max(0, Math.floor(options.rateLimit?.maxRetries ?? DEFAULT_RATE_LIMIT_RETRIES))
	const sleep = options.rateLimit?.sleep ?? abortableSleep
	let attempt = 0
	for (;;) {
		try {
			await options.onRequest?.(request)
			// The OpenAI SDK retries 429s with a sub-second generic backoff. Token-per-minute
			// buckets need a minute-window cooldown, so Clara owns these retries explicitly.
			return await client.chat.completions.create({ ...request }, { signal: options.signal, maxRetries: 0 })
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

	scan() {
		return this.guard?.scan() ?? null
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

function scanChoices(choices: Map<number, ChoiceState>) {
	const indices = [...choices.keys()].sort((a, b) => a - b)
	for (const index of indices) {
		const detection = choices.get(index)?.scan()
		if (detection) return { index, ...detection }
	}
	return null
}

function injectCorrective(request: OpenAI.Chat.ChatCompletionCreateParamsStreaming, attempt: number) {
	const messages = [...request.messages]
	messages.push({ role: "system", name: "clara_control", content: correctiveText(attempt) })
	request.messages = messages
}

function correctiveText(attempt: number): string {
	if (attempt === 0) {
		return "Runtime recovery: The previous attempt entered a thinking/output loop. Step back and continue without restating analysis you've already done. No tool call is required."
	}
	if (attempt === 1) {
		return "Runtime recovery: Two attempts have looped. Keep the next response brief and avoid repeating the same reasoning."
	}
	return "Runtime recovery: The loop repeated again. Stop repeating the same reasoning. A brief response or stopping is appropriate."
}
