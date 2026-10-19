import type { ShortcodeExecution } from "../shortcodes/runtime"
import { ShortcodeParser, type ShortcodeInvocation } from "../shortcodes/parser"
import type { RecipeSnapshot } from "../shortcodes/recipes"
import { SourceOutputGuard } from "./source-output"
import type OpenAI from "openai"
import { errorMessage, isAbortError } from "@clara/shared"
import { extractXmlToolCalls, stripXmlToolCalls } from "../llm/xml-tool-calls"
import { emitChatActivity, emitRunContextUsage, emitRunText, type ChatRun } from "./run-state"
import { ThinkTagWrapper } from "./think-wrapper"
import { visibleAssistantContent } from "./assistant-content"
import { streamLoopProtectedChatCompletion } from "../llm/loop-protected-chat"
import { reasoningDelta } from "../llm/chat-deltas"
import { contextSafetyMargin, estimateRequestSafetyTokens } from "./context-budget"

interface ChatChunkUsage {
	prompt_tokens?: unknown
	completion_tokens?: unknown
	total_tokens?: unknown
}

interface ChatChunkWithUsage {
	usage?: ChatChunkUsage
}

interface ChatUsageSnapshot {
	promptTokens?: number
	completionTokens?: number
	totalTokens: number
}

const LOOP_RETRY_MARKER = "\n\n[loop detected; retrying response]\n\n"
const LOOP_STOP_MARKER = "\n\n[loop detected; response stopped]\n\n"

export interface AssistantTurnInput {
	shortcodes?: readonly RecipeSnapshot[]
	onShortcode?: (invocation: ShortcodeInvocation) => Promise<ShortcodeExecution>
	run: ChatRun
	client: OpenAI
	model: string
	messages: OpenAI.Chat.ChatCompletionMessageParam[]
	tools: OpenAI.Chat.ChatCompletionTool[]
	temperature?: number
	reasoningEffort?: string
	maxTokens?: number
	contextWindow?: number
	requestIndex: number
	signal: AbortSignal
	tokenSeq: number
}

export interface AssistantTurnResult {
	shortcodeMessages?: OpenAI.Chat.ChatCompletionMessageParam[]
	shortcodeContinue?: boolean
	shortcodeToolNames?: string[]
	assistantContent: string
	emittedContent: string
	hasVisibleContent: boolean
	toolCalls: OpenAI.Chat.ChatCompletionChunk.Choice.Delta.ToolCall[]
	lastUsageTokens: number
	tokenSeq: number
}

export async function streamAssistantTurn(input: AssistantTurnInput): Promise<AssistantTurnResult> {
	emitChatActivity(input.run, "llm.request.started", {
		model: input.model,
		requestIndex: input.requestIndex,
		phase: "prefill",
	})
	let assistantContent = ""
	let emittedContent = ""
	let toolCalls: OpenAI.Chat.ChatCompletionChunk.Choice.Delta.ToolCall[] = []
	let thinkWrapper = new ThinkTagWrapper()
	let sourceGuard = new SourceOutputGuard()
	let sawFirstToken = false
	let lastUsage: ChatUsageSnapshot | null = null
	let tokenSeq = input.tokenSeq

	const emitToken = (channel: "reasoning" | "content", text: string) => {
		if (!sawFirstToken) {
			sawFirstToken = true
			emitChatActivity(input.run, "llm.first_token", {
				model: input.model,
				requestIndex: input.requestIndex,
				channel,
				tokenSeq: tokenSeq + 1,
			})
		}
		emitChatActivity(input.run, "llm.token", {
			model: input.model,
			requestIndex: input.requestIndex,
			channel,
			tokenSeq: ++tokenSeq,
			text,
		})
	}

	const shortcodeTasks: Promise<ShortcodeExecution>[] = []
	const shortcodeToolNames: string[] = []
	const render = (text: string) => {
		emittedContent += text
		emitRunText(input.run, text)
	}
	let retryingShortcodes = false
	const makeParser = (): ShortcodeParser | undefined =>
		input.onShortcode
			? new ShortcodeParser(input.shortcodes ?? [], render, (invocation) => {
					shortcodeToolNames.push(invocation.recipe.playbook ? "run_playbook" : invocation.recipe.tool_call!)
					const task = input.onShortcode!(
						retryingShortcodes
							? {
									...invocation,
									error: "Automatic model retry: inspect prior receipts before repeating this action.",
								}
							: invocation,
					)
					// Attach rejection handling immediately; failures are rethrown after stream cleanup.
					void task.catch(() => undefined)
					shortcodeTasks.push(task)
				})
			: undefined
	let parser = makeParser()
	const emitFiltered = (text: string) => {
		if (!text) return
		assistantContent += text
		if (parser) parser.push(text)
		else render(text)
	}
	const emitAssistantChunk = (raw: string) => emitFiltered(sourceGuard.push(raw))

	const response = streamLoopProtectedChatCompletion(
		input.client,
		{
			model: input.model,
			messages: input.messages,
			tools: input.tools.length > 0 ? input.tools : undefined,
			parallel_tool_calls: false,
			stream: true as const,
			stream_options: { include_usage: true },
			temperature: input.temperature,
			// "off" controls the template, rather than becoming a model effort label.
			...(input.reasoningEffort === "off"
				? { chat_template_kwargs: { enable_thinking: false } }
				: input.reasoningEffort
					? {
							reasoning_effort:
								input.reasoningEffort as OpenAI.Chat.ChatCompletionCreateParamsStreaming["reasoning_effort"],
						}
					: {}),
			max_tokens: completionTokenBudget(input),
		},
		{
			signal: input.signal,
			onLoopDetected: ({ willRetry }) => {
				toolCalls = []
				parser?.finish(false)
				retryingShortcodes = true
				parser = makeParser()
				const tail = thinkWrapper.finalize()
				if (tail) emitAssistantChunk(tail)
				emitAssistantChunk(sourceGuard.finish())
				sourceGuard = new SourceOutputGuard()
				emitAssistantChunk(willRetry ? LOOP_RETRY_MARKER : LOOP_STOP_MARKER)
				sourceGuard = new SourceOutputGuard()
				thinkWrapper = new ThinkTagWrapper()
			},
		},
	)

	let streamError: unknown = null
	try {
		for await (const chunk of response) {
			const usage = (chunk as ChatChunkWithUsage).usage
			if (typeof usage?.total_tokens === "number" && usage.total_tokens > 0) {
				lastUsage = {
					...(typeof usage.prompt_tokens === "number" ? { promptTokens: usage.prompt_tokens } : {}),
					...(typeof usage.completion_tokens === "number"
						? { completionTokens: usage.completion_tokens }
						: {}),
					totalTokens: usage.total_tokens,
				}
			}

			const delta = chunk.choices[0]?.delta
			const reasoning = reasoningDelta(delta)
			if (reasoning) {
				emitToken("reasoning", reasoning)
				emitAssistantChunk(thinkWrapper.push("reasoning", reasoning))
			}

			if (delta?.content) {
				emitToken("content", delta.content)
				emitAssistantChunk(thinkWrapper.push("content", delta.content))
			}

			if (delta?.tool_calls) {
				for (const toolCall of delta.tool_calls) {
					emitChatActivity(input.run, "tool.call.delta", {
						requestIndex: input.requestIndex,
						callIndex: toolCall.index,
						toolCallId: toolCall.id,
						nameDelta: toolCall.function?.name,
						argumentsDelta: toolCall.function?.arguments,
					})
					const existing = toolCalls[toolCall.index]
					if (!existing) {
						toolCalls[toolCall.index] = { ...toolCall }
					} else {
						existing.function = existing.function ?? {}
						existing.function.arguments =
							(existing.function.arguments ?? "") + (toolCall.function?.arguments ?? "")
						existing.function.name = existing.function.name ?? toolCall.function?.name
					}
				}
			}
		}
	} catch (err: unknown) {
		if (isAbortError(err)) {
			parser?.finish(false)
			await Promise.allSettled(shortcodeTasks)
			throw err
		}
		streamError = err
	}

	const remaining = sourceGuard.finish()
	emitFiltered(remaining)

	emitChatActivity(input.run, "llm.request.finished", {
		model: input.model,
		requestIndex: input.requestIndex,
		sawFirstToken,
		// `||` is intentional: a 0 token count must map to undefined (omit), which `??` would keep as 0.
		// eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing -- 0 must fall through to undefined; `??` would preserve it
		totalTokens: lastUsage?.totalTokens || undefined,
	})

	const tail = thinkWrapper.finalize()
	if (tail) emitAssistantChunk(tail)
	parser?.finish(!streamError && !input.signal.aborted)
	const shortcodeExecutions = await Promise.all(shortcodeTasks)
	const shortcodeMessages = shortcodeExecutions.flatMap((execution) => execution.messages)

	// Recover XML-dialect tool calls the backend could not parse natively — from
	// streamed content, or from a backend parse error whose message carries the
	// raw <tool_call> text.
	let recoveredParserError = false
	if (toolCalls.length === 0) {
		const recoverySource = assistantContent.includes("<tool_call>")
			? assistantContent
			: streamError
				? errorMessage(streamError)
				: ""
		if (recoverySource.includes("<tool_call>")) {
			const xmlCalls = extractXmlToolCalls(recoverySource)
			if (xmlCalls.length > 0) {
				recoveredParserError = Boolean(streamError) && !assistantContent.includes("<tool_call>")
				if (assistantContent.includes("<tool_call>")) assistantContent = stripXmlToolCalls(assistantContent)
				for (let i = 0; i < xmlCalls.length; i++) {
					toolCalls[i] = {
						index: i,
						id: xmlCalls[i].id,
						type: "function",
						function: { name: xmlCalls[i].name, arguments: xmlCalls[i].arguments },
					}
				}
			}
		}
	}
	// eslint-disable-next-line @typescript-eslint/only-throw-error -- rethrows the exact value caught from the stream (typed unknown); wrapping it would change the error identity callers depend on
	if (streamError && !recoveredParserError) throw streamError
	// Backends are instructed not to batch calls, but enforce the invariant here as
	// well so XML recovery or a non-conforming provider cannot bypass it.
	toolCalls = toolCalls
		.filter((call) => call?.function?.name)
		.sort((a, b) => a.index - b.index)
		.slice(0, 1)

	if (lastUsage)
		emitContextUsage(input.run, {
			model: input.model,
			requestIndex: input.requestIndex,
			...lastUsage,
		})

	return {
		shortcodeMessages,
		shortcodeContinue: shortcodeExecutions.some((execution) => execution.continue),
		shortcodeToolNames,
		assistantContent,
		emittedContent,
		hasVisibleContent: visibleAssistantContent(emittedContent).length > 0,
		toolCalls,
		lastUsageTokens: lastUsage?.totalTokens ?? 0,
		tokenSeq,
	}
}

function normalizeMaxTokens(value: number | undefined): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return 64_000
	return Math.max(1, Math.floor(value))
}

export function completionTokenBudget(
	input: Pick<AssistantTurnInput, "maxTokens" | "contextWindow" | "messages" | "tools">,
): number {
	const desired = normalizeMaxTokens(input.maxTokens)
	const contextWindow = input.contextWindow
	if (typeof contextWindow !== "number" || !Number.isFinite(contextWindow) || contextWindow <= 0) return desired
	const promptTokens = estimateRequestSafetyTokens(input.messages, input.tools)
	const safetyMargin = contextSafetyMargin(contextWindow)
	return Math.max(1, Math.min(desired, Math.floor(contextWindow) - promptTokens - safetyMargin))
}

function emitContextUsage(run: ChatRun, usage: { model: string; requestIndex: number } & ChatUsageSnapshot) {
	emitRunContextUsage(run, usage)
}
