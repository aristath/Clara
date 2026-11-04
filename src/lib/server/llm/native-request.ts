import { spawn } from "node:child_process"
import { join } from "node:path"
import type OpenAI from "openai"
import { appRoot } from "../core/app-root"
import { CLARA_DIR } from "../core/paths"
import { LLMOutputLoopError, type LoopDetection } from "./repetition-guard"

export interface ModelClient {
	baseURL: string
	apiKey: string
	priority: "interactive" | "normal" | "background"
	idleTimeoutMs?: number
}
export interface NativeRequestOptions {
	signal?: AbortSignal
	requestHeaders?: Record<string, string>
	maxRetries?: number
	onRequest?: (request: OpenAI.Chat.ChatCompletionCreateParamsStreaming) => void | Promise<void>
	onLoopDetected?: (event: { error: LLMOutputLoopError; attempt: number; willRetry: boolean }) => void | Promise<void>
}
interface NativeEvent {
	type: string
	chunk: OpenAI.Chat.ChatCompletionChunk
	result: OpenAI.Chat.ChatCompletion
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

/** Private, bounded-by-pipe streaming. A broken pipe is never replayed. */
export async function* nativeRequest(
	client: ModelClient,
	params: OpenAI.Chat.ChatCompletionCreateParams,
	options: NativeRequestOptions,
	protectedRequest: boolean,
): AsyncGenerator<OpenAI.Chat.ChatCompletionChunk, OpenAI.Chat.ChatCompletion | undefined> {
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
	let result: OpenAI.Chat.ChatCompletion | undefined
	try {
		send({
			client,
			params,
			protected: protectedRequest,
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
						yield event.chunk
						break
					case "result":
						result = event.result
						break
					case "request":
						await options.onRequest?.(event.request)
						send({ type: "ack", request: event.request })
						break
					case "loop":
						await options.onLoopDetected?.({
							error: new LLMOutputLoopError(event.detection),
							attempt: event.attempt,
							willRetry: event.willRetry,
						})
						send({ type: "ack" })
						break
					case "error":
						if (event.error.name === "LLMOutputLoopError" && event.error.detection)
							throw new LLMOutputLoopError(event.error.detection)
						throw Object.assign(new Error(event.error.message), event.error, {
							headers: new Headers(event.error.headers),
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
		return result
	} finally {
		stop()
		await finished.catch(() => undefined)
	}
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
