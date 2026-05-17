import type OpenAI from "openai"
import { createLLMOutputLoopGuard, LLMOutputLoopError, type LoopGuardConfig } from "./repetition-guard"

type ChatChunk = OpenAI.Chat.ChatCompletionChunk

export type LoopGuardAction = "heal" | "log"

export interface LoopProtectedChatOptions {
	signal?: AbortSignal
	loopGuard?: Partial<LoopGuardConfig> | false
	maxRetries?: number
	action?: LoopGuardAction
	replayPartial?: boolean
	onLoopDetected?: (error: LLMOutputLoopError, attempt: number) => void | Promise<void>
}

interface ChoiceSnapshot {
	index: number
	content: string
	reasoningContent: string
}

type FieldKind = "reasoning" | "content"

interface Segment {
	detStart: number
	detEnd: number
	field: FieldKind
	fieldStart: number
}

const DEFAULT_MAX_RETRIES = envInt("CLARA_LOOP_GUARD_MAX_RETRIES", 3)
const DEFAULT_ACTION = envAction(process.env.CLARA_LOOP_GUARD_ACTION)
const DEFAULT_REPLAY_PARTIAL = process.env.CLARA_LOOP_GUARD_REPLAY_PARTIAL !== "false"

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
	const replayPartial = options.replayPartial ?? DEFAULT_REPLAY_PARTIAL
	const request = cloneRequest(params)

	for (let attempt = 0; ; attempt++) {
		const requestAbort = new AbortController()
		const parentSignal = options.signal
		const abortFromParent = () => requestAbort.abort(parentSignal?.reason)
		if (parentSignal?.aborted) requestAbort.abort(parentSignal.reason)
		else parentSignal?.addEventListener("abort", abortFromParent, { once: true })

		const choices = new Map<number, ChoiceState>()
		let loopError: LLMOutputLoopError | null = null
		let loopChoice = 0
		let loopPeriod = 0
		let loopRepeats = 0

		const detect = () => {
			if (loopError) return
			const hit = scanChoices(choices)
			if (!hit) return
			loopChoice = hit.index
			loopPeriod = hit.period
			loopRepeats = hit.repeats
			loopError = new LLMOutputLoopError({
				period: hit.period,
				repeats: hit.repeats,
				snippet: hit.snippet,
			})
			if (action === "log") {
				console.warn(loopError.message)
				return
			}
			requestAbort.abort(loopError)
		}

		const firstGuard = createLLMOutputLoopGuard(options.loopGuard)
		const intervalMs = firstGuard?.checkIntervalMs ?? 0
		const timer = intervalMs > 0 ? setInterval(detect, intervalMs) : null

		try {
			const stream = await client.chat.completions.create(request, { signal: requestAbort.signal })
			for await (const chunk of stream) {
				feedChoices(choices, chunk, options.loopGuard)
				if (intervalMs === 0) detect()
				if (loopError && action !== "log") throw loopError
				yield chunk
			}
			if (loopError && action !== "log") throw loopError
			return
		} catch (err) {
			if (!loopError) throw err
			if (action === "log") throw err
			await options.onLoopDetected?.(loopError, attempt)
			if (attempt >= maxRetries) throw loopError
			injectCorrective(request, attempt, replayPartial ? buildPartials(choices, loopChoice, loopPeriod, loopRepeats) : [])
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
	let reasoning = ""
	for await (const chunk of streamLoopProtectedChatCompletion(client, {
		...params,
		stream: true,
	}, {
		...options,
		onLoopDetected: async (error, attempt) => {
			content = ""
			reasoning = ""
			await options.onLoopDetected?.(error, attempt)
		},
	})) {
		for (const choice of chunk.choices) {
			const delta = choice.delta
			if (delta?.content) content += delta.content
			const r = reasoningDelta(delta)
			if (r) reasoning += r
		}
	}
	return {
		id: "loop-protected",
		object: "chat.completion",
		created: Math.floor(Date.now() / 1000),
		model: params.model,
		choices: [{
			index: 0,
				message: {
					role: "assistant",
					content,
					refusal: null,
				},
			finish_reason: "stop",
			logprobs: null,
		}],
	} as OpenAI.Chat.ChatCompletion
}

class ChoiceState {
	private readonly guard
	private detTotal = 0
	private content = ""
	private reasoning = ""
	private segments: Segment[] = []

	constructor(config: Partial<LoopGuardConfig> | false | undefined) {
		this.guard = createLLMOutputLoopGuard(config)
	}

	appendTracked(field: FieldKind, text: string) {
		if (!text || !this.guard) return
		const bytes = Buffer.from(text)
		const segment: Segment = {
			detStart: this.detTotal,
			detEnd: this.detTotal + bytes.length,
			field,
			fieldStart: Buffer.byteLength(field === "reasoning" ? this.reasoning : this.content),
		}
		if (field === "reasoning") this.reasoning += text
		else this.content += text
		this.segments.push(segment)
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

	snapshot(index: number, period: number, repeats: number): ChoiceSnapshot {
		if (!this.guard || period <= 0) return { index, content: this.content, reasoningContent: this.reasoning }
		const extent = Math.max(repeats, this.guard.loopExtent(period))
		const truncPoint = Math.max(0, this.detTotal - extent * period)
		let content = ""
		let reasoningContent = ""
		for (const segment of this.segments) {
			if (segment.detStart >= truncPoint) break
			let keep = segment.detEnd - segment.detStart
			if (segment.detEnd > truncPoint) keep = truncPoint - segment.detStart
			if (keep <= 0) continue
			if (segment.field === "reasoning") {
				reasoningContent += sliceByBytes(this.reasoning, segment.fieldStart, keep)
			} else {
				content += sliceByBytes(this.content, segment.fieldStart, keep)
			}
		}
		return { index, content, reasoningContent }
	}
}

function cloneRequest(params: OpenAI.Chat.ChatCompletionCreateParamsStreaming): OpenAI.Chat.ChatCompletionCreateParamsStreaming {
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
		if (reasoning) state.appendTracked("reasoning", reasoning)
		if (delta?.content) state.appendTracked("content", delta.content)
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

function buildPartials(choices: Map<number, ChoiceState>, loopChoice: number, period: number, repeats: number): ChoiceSnapshot[] {
	const out: ChoiceSnapshot[] = []
	const indices = [...choices.keys()].sort((a, b) => a - b)
	for (const index of indices) {
		const state = choices.get(index)
		if (!state) continue
		const snap = state.snapshot(index, index === loopChoice ? period : 0, repeats)
		if (snap.content || snap.reasoningContent) out.push(snap)
	}
	return out
}

function injectCorrective(
	request: OpenAI.Chat.ChatCompletionCreateParamsStreaming,
	attempt: number,
	partials: ChoiceSnapshot[],
) {
	const messages = [...request.messages]
	const snap = pickPartial(partials)
	if (snap) {
		const body = assistantBody(snap)
		if (body) messages.push({ role: "assistant", content: body })
	}
	messages.push({ role: "user", content: correctiveText(attempt) })
	request.messages = messages
}

function pickPartial(partials: ChoiceSnapshot[]): ChoiceSnapshot | null {
	return partials
		.filter((snap) => snap.content || snap.reasoningContent)
		.sort((a, b) => a.index - b.index)[0] ?? null
}

function assistantBody(snap: ChoiceSnapshot): string {
	return `${snap.reasoningContent ? `<think>${snap.reasoningContent}</think>` : ""}${snap.content}`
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

function reasoningDelta(delta: ChatChunk["choices"][number]["delta"] | undefined): string {
	if (!delta) return ""
	const raw = delta as { reasoning_content?: unknown; thinking?: unknown }
	return `${typeof raw.reasoning_content === "string" ? raw.reasoning_content : ""}${typeof raw.thinking === "string" ? raw.thinking : ""}`
}

function sliceByBytes(text: string, start: number, bytes: number): string {
	return Buffer.from(text).subarray(start, start + bytes).toString("utf-8")
}
