import { spawn } from "node:child_process"
import { join } from "node:path"
import type OpenAI from "openai"
import type { LoopProtectedChatOptions } from "./loop-protected-chat"
import type { ToolCall } from "./tool-calls"
import { appRoot } from "../core/app-root"
import { CLARA_DIR } from "../core/paths"
import { LLMOutputLoopError, type LoopDetection } from "./repetition-guard"

export type AgentEvent =
	| { kind: "content" | "reasoning"; text: string }
	| { kind: "tool-start"; call: ToolCall }
	| { kind: "tool-result"; call: ToolCall; message: OpenAI.Chat.ChatCompletionToolMessageParam }
export interface AgentResult {
	content: string
	messages: OpenAI.Chat.ChatCompletionMessageParam[]
	rounds: number
	stoppedReason: "done" | "max_rounds" | "aborted"
}

export interface ModelClient {
	baseURL: string
	apiKey: string
	priority: "interactive" | "normal" | "background"
	idleTimeoutMs?: number
}
/** Domain callers provide messages/options; Go constructs provider-specific fields. */
export interface CompletionInput {
	model: string
	messages: OpenAI.Chat.ChatCompletionMessageParam[]
	temperature?: number
	maxTokens?: number
	thinking?: boolean
	reasoningEffort?: string | null
}
export interface NativeRequestOptions {
	signal?: AbortSignal
	requestHeaders?: Record<string, string>
	maxRetries?: number
	onRequest?: (
		request: OpenAI.Chat.ChatCompletionCreateParamsStreaming,
		checkOnly?: boolean,
	) => void | { superseded: boolean } | Promise<void | { superseded: boolean }>
	onLoopDetected?: (event: {
		error: LLMOutputLoopError
		attempt: number
		willRetry: boolean
	}) => void | { superseded: boolean } | Promise<void | { superseded: boolean }>
}
interface NativeEvent {
	type: string
	chunk: OpenAI.Chat.ChatCompletionChunk
	result: OpenAI.Chat.ChatCompletion | AgentResult
	event: AgentEvent | TurnEvent
	request: OpenAI.Chat.ChatCompletionCreateParamsStreaming
	detection: LoopDetection
	attempt: number
	willRetry: boolean
	error: {
		name?: string
		detection?: LoopDetection
		message: string
		status?: number
		headers?: Record<string, string>
		error?: unknown
	}
}

export interface ChatCallback {
	type: "chat-callback"
	name: string
	data: {
		requestIndex: number
		contextWindow: number
		newThought: boolean
		message: OpenAI.Chat.ChatCompletionMessageParam
		transient: boolean
		toolCalls: OpenAI.Chat.ChatCompletionChunk.Choice.Delta.ToolCall[]
	}
}

type NativeCallback = AgentCallback | ChatCallback

export type AgentCallback =
	| { type: "prepare"; messages: OpenAI.Chat.ChatCompletionMessageParam[]; round: number }
	| { type: "turn" | "call-ids"; calls: ToolCall[] }
	| { type: "tool"; call: ToolCall; args: Record<string, unknown> }
	| { type: "xml-ids"; calls: ToolCall[] }

/** Private, bounded-by-pipe streaming. A broken pipe is never replayed. */
export async function* nativeInvocation(
	client: ModelClient,
	input: Record<string, unknown>,
	options: NativeRequestOptions,
	callback?: (event: NativeCallback) => Record<string, unknown> | Promise<Record<string, unknown>>,
): AsyncGenerator<NativeEvent> {
	if (typeof client?.baseURL !== "string") throw new Error("A configured model connection is required")
	const signal = options.signal
	signal?.throwIfAborted()
	const child = spawn(join(appRoot(), ".bin/llm-response"), ["--request"], { stdio: "pipe" })
	let details = ""
	let force: ReturnType<typeof setTimeout> | undefined
	const stop = () => {
		if (child.exitCode !== null || child.signalCode !== null) return
		child.kill("SIGTERM")
		force ??= setTimeout(() => child.kill("SIGKILL"), 2000)
	}
	const finished = new Promise<void>((resolve, reject) => {
		child.once("error", reject)
		child.once("close", (code) => {
			clearTimeout(force)
			signal?.removeEventListener("abort", stop)
			if (signal?.aborted)
				reject(
					signal.reason instanceof Error
						? signal.reason
						: new Error(String(signal.reason ?? "Model request cancelled")),
				)
			else if (code !== 0) reject(new Error(details.trim() || "Native model request disconnected"))
			else resolve()
		})
	})
	void finished.catch(() => undefined)
	child.stderr.on("data", (data: Buffer) => {
		details = (details + data.toString()).slice(-1024 * 1024)
	})
	child.stdin.on("error", () => undefined)
	signal?.addEventListener("abort", stop, { once: true })
	if (signal?.aborted) stop()
	const send = (value: unknown) => {
		signal?.throwIfAborted()
		child.stdin.write(JSON.stringify(value) + "\n")
	}
	child.stdout.setEncoding("utf8")
	let pending = "",
		done = false
	try {
		send({
			client,
			...input,
			templateDirectory: join(CLARA_DIR, "model-templates"),
			options: {
				...options,
				signal: undefined,
				onRequest: !!options.onRequest,
				onLoopDetected: !!options.onLoopDetected,
			},
		})
		for await (const data of child.stdout) {
			pending += data as string
			let boundary: number
			while ((boundary = pending.indexOf("\n")) !== -1) {
				const event = JSON.parse(pending.slice(0, boundary)) as NativeEvent
				pending = pending.slice(boundary + 1)
				signal?.throwIfAborted()
				switch (event.type) {
					case "chunk":
					case "result":
					case "agent-event":
					case "turn-event":
					case "chat-result":
					case "agent-result":
						yield event
						break
					case "prepare":
					case "turn":
					case "call-ids":
					case "tool":
					case "xml-ids":
					case "chat-callback":
						if (!callback) throw new Error("Missing native agent callback")
						send({ type: "ack", ...(await callback(event as unknown as NativeCallback)) })
						break
					case "request-check":
					case "request":
						send({
							type: "ack",
							request: event.request,
							...((await options.onRequest?.(event.request, event.type === "request-check")) ?? {}),
						})
						break
					case "loop": {
						const ack = await options.onLoopDetected?.({
							error: new LLMOutputLoopError(event.detection),
							attempt: event.attempt,
							willRetry: event.willRetry,
						})
						send({ type: "ack", ...ack })
						break
					}
					case "error":
						if (event.error.name === "LLMOutputLoopError" && event.error.detection)
							throw new LLMOutputLoopError(event.error.detection)
						throw Object.assign(new Error(event.error.message), event.error, {
							headers: new Headers(event.error.headers),
							provider: event.error,
						})
					case "warning":
						console.warn(event.error.message)
						break
					case "done":
						done = true
						break
					default:
						throw new Error("Unknown native model response")
				}
			}
		}
		await finished
		if (!done || pending) throw new Error("Native model request ended without completion; request was not replayed")
	} finally {
		stop()
		await finished.catch(() => undefined)
	}
}

export async function* nativeRequest(
	client: ModelClient,
	params: OpenAI.Chat.ChatCompletionCreateParams | CompletionInput,
	options: NativeRequestOptions,
	protectedRequest: boolean | "completion",
): AsyncGenerator<OpenAI.Chat.ChatCompletionChunk, OpenAI.Chat.ChatCompletion | undefined> {
	let result: OpenAI.Chat.ChatCompletion | undefined
	for await (const event of nativeInvocation(
		client,
		{
			params,
			protected: protectedRequest === true,
			...(protectedRequest === "completion" ? { mode: "completion" } : {}),
		},
		options,
	)) {
		if (event.type === "chunk") yield event.chunk
		else if (event.type === "result") result = event.result as OpenAI.Chat.ChatCompletion
	}
	return result
}

export async function* nativeAgent(
	client: ModelClient,
	input: {
		messages: OpenAI.Chat.ChatCompletionMessageParam[]
		request: {
			model: string
			contextWindow: number
			maxTokens?: number
			temperature?: number
			reasoningEffort?: string | null
		}
		maxRounds?: number
		resultLimitTemplate: string
	},
	options: LoopProtectedChatOptions,
	callback: (event: AgentCallback) => Promise<Record<string, unknown>>,
): AsyncGenerator<AgentEvent, AgentResult> {
	if (options.signal?.aborted)
		return { content: "", messages: [...input.messages], rounds: 0, stoppedReason: "aborted" }

	let result: AgentResult | undefined
	for await (const event of nativeInvocation(client, { mode: "agent", ...input }, options, async (event) => {
		if (event.type === "chat-callback") throw new Error("Unexpected chat callback")
		return callback(event)
	})) {
		if (event.type === "agent-event") yield event.event as AgentEvent
		else if (event.type === "agent-result") result = event.result as AgentResult
	}
	if (!result) throw new Error("Native agent returned no result")
	return result
}

export type TurnEvent =
	| { kind: "activity"; name: string; data: Record<string, unknown> }
	| { kind: "text"; text: string }
	| { kind: "usage"; usage: Parameters<typeof import("../chat/run-state").emitRunContextUsage>[1] }

export async function nativeChat(
	client: ModelClient,
	input: Record<string, unknown>,
	options: NativeRequestOptions,
	publish: (event: TurnEvent) => void | Promise<void>,
	callback: (event: NativeCallback) => Promise<Record<string, unknown>>,
): Promise<{ error: string }> {
	let result: { error: string } | undefined
	for await (const event of nativeInvocation(client, { mode: "chat", ...input }, options, callback)) {
		if (event.type === "turn-event") await publish(event.event as TurnEvent)
		else if (event.type === "chat-result") result = event.result as unknown as { error: string }
	}
	if (!result) throw new Error("Native chat returned no result")
	return result
}

export async function createChatCompletion(
	client: ModelClient,
	params: OpenAI.Chat.ChatCompletionCreateParamsNonStreaming,
	options: { signal?: AbortSignal; maxRetries?: number; headers?: Record<string, string> } = {},
): Promise<OpenAI.Chat.ChatCompletion> {
	const request = nativeRequest(
		client,
		params,
		{ signal: options.signal, maxRetries: options.maxRetries, requestHeaders: options.headers },
		false,
	)
	const reply = await request.next()
	if (!reply.done || !reply.value) {
		await request.return(undefined)
		throw new Error("Model returned no completion")
	}
	return reply.value
}

export async function* streamChatCompletion(
	client: ModelClient,
	params: OpenAI.Chat.ChatCompletionCreateParamsStreaming,
	options: NativeRequestOptions = {},
) {
	yield* nativeRequest(client, params, options, false)
}
