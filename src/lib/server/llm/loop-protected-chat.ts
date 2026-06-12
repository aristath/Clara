import type OpenAI from "openai"
import { reasoningDelta } from "./chat-deltas"
import { createLLMOutputLoopGuard, LLMOutputLoopError, type LoopGuardConfig } from "./repetition-guard"

type ChatChunk = OpenAI.Chat.ChatCompletionChunk

export type LoopGuardAction = "heal" | "log"

export interface LoopProtectedChatOptions {
	signal?: AbortSignal
	loopGuard?: Partial<LoopGuardConfig> | false
	maxRetries?: number
	action?: LoopGuardAction
	// Single event object (not positional args) so each consumer destructures only the
	// fields it needs — e.g. a handler that only cares about `willRetry` need not name `error`.
	onLoopDetected?: (event: { error: LLMOutputLoopError; attempt: number; willRetry: boolean }) => void | Promise<void>
}

const DEFAULT_MAX_RETRIES = envInt("CLARA_LOOP_GUARD_MAX_RETRIES", 3)
const DEFAULT_ACTION = envAction(process.env.CLARA_LOOP_GUARD_ACTION)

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
	const request = cloneRequest(params)

	for (let attempt = 0; ; attempt++) {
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
			const stream = await client.chat.completions.create(request, { signal: requestAbort.signal })
			for await (const chunk of stream) {
				feedChoices(choices, chunk, options.loopGuard)
				if (intervalMs === 0) detect()
				if (loop.error && action !== "log") throw loop.error
				yield chunk
			}
			if (loop.error && action !== "log") throw loop.error
			return
		} catch (err) {
			if (!loop.error) throw err
			if (action === "log") throw err
			const willRetry = attempt < maxRetries
			await options.onLoopDetected?.({ error: loop.error, attempt, willRetry })
			if (!willRetry) throw loop.error
			injectCorrective(request, attempt)
			continue
		} finally {
			if (timer) clearInterval(timer)
			parentSignal?.removeEventListener("abort", abortFromParent)
		}
	}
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

function cloneRequest(
	params: OpenAI.Chat.ChatCompletionCreateParamsStreaming,
): OpenAI.Chat.ChatCompletionCreateParamsStreaming {
	return {
		...params,
		messages: params.messages.map((message) => structuredClone(message)),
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
	messages.push({ role: "user", content: correctiveText(attempt) })
	request.messages = messages
}

function correctiveText(attempt: number): string {
	if (attempt === 0) {
		return "[INTERRUPT - automated Clara notice] The previous attempt entered a thinking/output loop. Step back, identify the real next concrete action, and proceed without restating analysis you've already done."
	}
	if (attempt === 1) {
		return "[INTERRUPT - automated Clara notice] Two attempts have looped. Skip all deliberation and produce the next tool call or concrete output directly."
	}
	return "[INTERRUPT - automated Clara notice] The loop repeated again. Use the shortest non-repetitive path forward: one concrete tool call or one concrete answer, no thinking, no commentary."
}
