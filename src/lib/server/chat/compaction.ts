import type OpenAI from "openai"
import { createLoopProtectedChatCompletion } from "../llm/loop-protected-chat"
import { llmString } from "../llm/strings"
import { messageParamText, toCompactionWireMessages, toWireMessages } from "./messages"
import { normalizeContent } from "$lib/types/chat"
import { errorMessage, isAbortError } from "@clara/shared"
import { recordContextDiagnostic } from "./context-diagnostics"

export interface ContextCompactionOptions {
	keepRecentTokens?: number
	summaryMaxTokens?: number
	contextWindow?: number
	wireModel?: string
	/** Automatic maintenance can summarize completed exchanges inside the current user turn. */
	completedSteps?: boolean
	currentRequest?: string
	protectedMessages?: OpenAI.Chat.ChatCompletionMessageParam[]
}

export interface StoredCompactionMessage {
	id?: number
	kind?: "raw" | "summary"
	role: "user" | "assistant"
	content: unknown
}

export interface CompactedStoredConversation {
	storedMessages: StoredCompactionMessage[]
	wireMessages: OpenAI.Chat.ChatCompletionMessageParam[]
	summaryContent: string
	summaryMode: "semantic" | "single_sentence" | "reference_only"
	sourceMessageIds: number[]
	retainedMessageIds: number[]
}

interface PreparedStoredEntry {
	stored: StoredCompactionMessage
	wire: OpenAI.Chat.ChatCompletionMessageParam[]
}

const MESSAGE_PROTOCOL_TOKENS = 8
const TOOL_PROTOCOL_TOKENS = 16
const IMAGE_INPUT_TOKENS = 8_192
const VIDEO_INPUT_TOKENS = 32_768
const AUDIO_INPUT_TOKENS = 16_000
const TEXT_BYTES_PER_TOKEN = 4
const SAFETY_TEXT_BYTES_PER_TOKEN = 3
const SAFETY_MESSAGE_PROTOCOL_TOKENS = 64
const SAFETY_TOOL_PROTOCOL_TOKENS = 64
const SAFETY_IMAGE_INPUT_TOKENS = 32_768
const SAFETY_VIDEO_INPUT_TOKENS = 65_536
const SAFETY_AUDIO_INPUT_TOKENS = 64_000
const MICRO_SUMMARY_MAX_TOKENS = 150
export const UNKNOWN_MODEL_PLANNING_CONTEXT = 16_384

export function estimateTokens(messages: OpenAI.Chat.ChatCompletionMessageParam[]): number {
	let tokens = 0
	for (const message of messages) {
		tokens += MESSAGE_PROTOCOL_TOKENS
		if (typeof message.content === "string") {
			tokens += estimateTextTokens(message.content)
		} else if (Array.isArray(message.content)) {
			for (const part of message.content) {
				if (typeof part !== "object" || part === null) continue
				if ("text" in part && typeof part.text === "string") tokens += estimateTextTokens(part.text)
				else if ("image_url" in part) tokens += IMAGE_INPUT_TOKENS
				else if ("video_url" in part) tokens += VIDEO_INPUT_TOKENS
				else if ("input_audio" in part) tokens += AUDIO_INPUT_TOKENS
			}
		}
	}
	return Math.ceil(tokens)
}

export function estimateRequestTokens(
	messages: OpenAI.Chat.ChatCompletionMessageParam[],
	tools: OpenAI.Chat.ChatCompletionTool[] = [],
): number {
	let tokens = estimateTokens(messages)
	for (const message of messages) {
		if (message.role === "assistant" && message.tool_calls) {
			tokens += TOOL_PROTOCOL_TOKENS + estimateStructuredTokens(message.tool_calls)
		}
		if (message.role === "tool") tokens += TOOL_PROTOCOL_TOKENS
	}
	if (tools.length > 0) tokens += tools.length * TOOL_PROTOCOL_TOKENS + estimateStructuredTokens(tools)
	return Math.ceil(tokens)
}

/**
 * A deliberately more conservative request estimate for the final dispatch
 * guard. Planning uses the calibrated estimate above so ordinary prose does
 * not compact at a fraction of the advertised threshold; this estimate gives
 * the dispatch path additional room for tokenizer and multimodal variance.
 */
export function estimateRequestSafetyTokens(
	messages: OpenAI.Chat.ChatCompletionMessageParam[],
	tools: OpenAI.Chat.ChatCompletionTool[] = [],
): number {
	let tokens = estimateTokensWith(
		messages,
		estimateSafetyTextTokens,
		SAFETY_IMAGE_INPUT_TOKENS,
		SAFETY_VIDEO_INPUT_TOKENS,
		SAFETY_AUDIO_INPUT_TOKENS,
		SAFETY_MESSAGE_PROTOCOL_TOKENS,
	)
	for (const message of messages) {
		if (message.role === "assistant" && message.tool_calls) {
			tokens +=
				SAFETY_TOOL_PROTOCOL_TOKENS + estimateStructuredTokens(message.tool_calls, estimateSafetyTextTokens)
		}
		if (message.role === "tool") tokens += SAFETY_TOOL_PROTOCOL_TOKENS
	}
	if (tools.length > 0) {
		tokens += tools.length * SAFETY_TOOL_PROTOCOL_TOKENS + estimateStructuredTokens(tools, estimateSafetyTextTokens)
	}
	return Math.ceil(tokens)
}

export function contextSafetyMargin(contextWindow: number): number {
	return Math.max(2_048, Math.ceil(contextWindow * 0.05))
}

export function boundedSummaryMaxTokens(configured: number, activeContextWindow: number, occupiedTokens = 0): number {
	const available = activeContextWindow - contextSafetyMargin(activeContextWindow) - 2_048 - occupiedTokens
	return Math.min(Math.max(256, Math.floor(configured)), Math.max(256, available))
}

export function resolveEffectiveContextWindow(
	configuredSize: number | undefined,
	modelContextWindow: number | undefined,
): number | undefined {
	const configured = positiveInteger(configuredSize)
	const discovered = positiveInteger(modelContextWindow)
	if (configured && discovered) return Math.min(configured, discovered)
	return configured ?? discovered
}

export function resolvePlanningContextWindow(
	configuredSize: number | undefined,
	modelContextWindow: number | undefined,
): number {
	return resolveEffectiveContextWindow(configuredSize, modelContextWindow) ?? UNKNOWN_MODEL_PLANNING_CONTEXT
}

export function compactionThreshold(contextWindow: number, reservePercent: number): number {
	const reserve = Math.max(5, Math.min(50, Math.floor(reservePercent)))
	return Math.floor(contextWindow * (1 - reserve / 100))
}

export async function compactConversation(
	client: OpenAI,
	model: string,
	messages: OpenAI.Chat.ChatCompletionMessageParam[],
	lastAssistantContent: string,
	signal?: AbortSignal,
	options: ContextCompactionOptions = {},
): Promise<OpenAI.Chat.ChatCompletionMessageParam[]> {
	const allMessages = [
		...messages,
		...(lastAssistantContent ? [{ role: "assistant" as const, content: lastAssistantContent }] : []),
	]
	const { summaryMessages, recentMessages } = splitRecentMessages(allMessages, options.keepRecentTokens ?? 0)
	const summary = await summarizeConversation(client, model, summaryMessages, signal, options)
	return [
		{ role: "user", content: llmString("compaction.continuation_user") },
		{ role: "assistant", content: llmString("compaction.continuation_assistant", { summary }) },
		...recentMessages,
	]
}

export async function compactStoredConversation(
	client: OpenAI,
	model: string,
	messages: StoredCompactionMessage[],
	signal?: AbortSignal,
	options: ContextCompactionOptions = {},
): Promise<CompactedStoredConversation> {
	const prepared: PreparedStoredEntry[] = messages
		.filter(hasStoredMessageBody)
		.map((stored) => ({ stored, wire: toCompactionWireMessages(stored, { model: options.wireModel ?? model }) }))
		.filter((entry) => entry.wire.length > 0)
	const { summaryEntries, recentEntries } = options.completedSteps
		? await splitCompletedSteps(
				prepared,
				options.keepRecentTokens ?? 0,
				options.protectedMessages,
				options.wireModel ?? model,
			)
		: splitRecentStoredMessages(prepared, options.keepRecentTokens ?? 0)
	const summary = await summarizeStoredEntriesWithRecovery(client, model, summaryEntries, signal, {
		...options,
		currentRequest: options.completedSteps
			? prepared
					.findLast((entry) => entry.stored.role === "user")
					?.wire.map(messageParamText)
					.join("\n")
			: options.currentRequest,
	})
	const continuation: StoredCompactionMessage[] = [
		{ role: "user", content: llmString("compaction.continuation_user") },
		{ role: "assistant", content: llmString("compaction.continuation_assistant", { summary: summary.content }) },
	]
	const wireContinuation: OpenAI.Chat.ChatCompletionMessageParam[] = continuation.map((message) => ({
		role: message.role,
		content: message.content as string,
	}))
	const recentWireMessages = (
		await Promise.all(
			recentEntries.map((entry) => toWireMessages(entry.stored, { model: options.wireModel ?? model })),
		)
	).flat()
	return {
		storedMessages: [...continuation, ...recentEntries.map((entry) => entry.stored)],
		wireMessages: [...wireContinuation, ...recentWireMessages],
		summaryContent: summary.content,
		summaryMode: summary.mode,
		sourceMessageIds: summaryEntries.flatMap((entry) => (entry.stored.id === undefined ? [] : [entry.stored.id])),
		retainedMessageIds: recentEntries.flatMap((entry) => (entry.stored.id === undefined ? [] : [entry.stored.id])),
	}
}

async function summarizeStoredEntriesWithRecovery(
	client: OpenAI,
	model: string,
	entries: PreparedStoredEntry[],
	signal: AbortSignal | undefined,
	options: ContextCompactionOptions,
): Promise<{ content: string; mode: "semantic" | "single_sentence" | "reference_only" }> {
	try {
		return {
			content: await summarizeConversation(
				client,
				model,
				entries.flatMap((entry) => entry.wire),
				signal,
				options,
			),
			mode: "semantic",
		}
	} catch (error) {
		if (signal?.aborted || isAbortError(error)) throw error
		recordContextDiagnostic("summary.failed", {
			model,
			contextWindow: options.contextWindow,
			sourceMessages: entries.length,
			firstSourceId: entries[0]?.stored.id,
			lastSourceId: entries.at(-1)?.stored.id,
			error: errorMessage(error),
		})
		if (!isContextSizeError(error)) throw error
		if (entries.length > 1) {
			const middle = Math.ceil(entries.length / 2)
			const children = [
				await summarizeStoredEntriesWithRecovery(client, model, entries.slice(0, middle), signal, options),
				await summarizeStoredEntriesWithRecovery(client, model, entries.slice(middle), signal, options),
			]
			const combined = children.map((child) => child.content).join("\n\n")
			return {
				content: await summarizeConversation(
					client,
					model,
					[{ role: "assistant", content: combined }],
					signal,
					options,
				),
				mode: "semantic",
			}
		}
		const entry = entries[0]
		if (!entry?.stored.id) throw error
		return {
			content: await summarizeSingleStoredMessage(client, model, entry, signal, options),
			mode: "single_sentence",
		}
	}
}

export function isContextSizeError(error: unknown): boolean {
	const message = errorMessage(error)
	return [
		/context[_ ]length[_ ]exceed/i,
		/maximum context (?:length|window)/i,
		/context (?:length|window).{0,40}(?:exceed|limit|too (?:large|long))/i,
		/(?:prompt|input|request).{0,40}too (?:large|long)/i,
		/(?:prompt|input).{0,40}(?:length|tokens?).{0,40}exceed/i,
		/too many tokens/i,
		/token limit/i,
		/max(?:imum)? sequence length/i,
	].some((pattern) => pattern.test(message))
}

async function summarizeSingleStoredMessage(
	client: OpenAI,
	model: string,
	entry: PreparedStoredEntry,
	signal: AbortSignal | undefined,
	options: ContextCompactionOptions,
): Promise<string> {
	const message = entry.wire.map(compactableLine).filter(Boolean).join("\n")
	const prompt = `Summarize this conversation message in one factual sentence. Preserve exact names, numbers, paths, decisions, errors, and outcomes.\n\n${message}`
	const result = await createLoopProtectedChatCompletion(
		client,
		{
			model,
			messages: [
				{ role: "system", content: "Produce only the factual one-sentence summary." },
				{ role: "user", content: prompt },
			],
			max_tokens: summaryTokenBudget(
				prompt,
				{ ...options, summaryMaxTokens: MICRO_SUMMARY_MAX_TOKENS },
				MICRO_SUMMARY_MAX_TOKENS,
			),
		},
		{ signal },
	)
	const summary = result.choices[0]?.message?.content?.trim() ?? ""
	if (!summary) throw new Error("Single-message compaction returned an empty summary")
	return `Message #${entry.stored.id}: ${summary}`
}

function splitRecentMessages(
	messages: OpenAI.Chat.ChatCompletionMessageParam[],
	keepRecentTokens: number,
): {
	summaryMessages: OpenAI.Chat.ChatCompletionMessageParam[]
	recentMessages: OpenAI.Chat.ChatCompletionMessageParam[]
} {
	const conversational = messages.filter((message) => message.role !== "system" && message.role !== "developer")
	const userIndexes = conversational.flatMap((message, index) => (message.role === "user" ? [index] : []))
	if (userIndexes.length < 2) {
		throw new Error("Context compaction requires an older completed turn; the latest user request was left intact")
	}

	let start = userIndexes.at(-1)!
	for (let index = userIndexes.length - 2; keepRecentTokens > 0 && index >= 0; index--) {
		const candidate = userIndexes[index]
		if (candidate === 0) break
		if (estimateTokens(conversational.slice(candidate)) > keepRecentTokens) break
		start = candidate
	}
	return {
		summaryMessages: conversational.slice(0, start),
		recentMessages: conversational.slice(start),
	}
}

function splitRecentStoredMessages<
	T extends { stored: StoredCompactionMessage; wire: OpenAI.Chat.ChatCompletionMessageParam[] },
>(entries: T[], keepRecentTokens: number): { summaryEntries: T[]; recentEntries: T[] } {
	const userIndexes = entries.flatMap((entry, index) => (entry.stored.role === "user" ? [index] : []))
	const latestUserIndex = userIndexes.at(-1)
	if (latestUserIndex === undefined || latestUserIndex === 0) {
		throw new Error("Context compaction requires an older completed turn; the latest user request was left intact")
	}

	let start = latestUserIndex
	for (let index = userIndexes.length - 2; keepRecentTokens > 0 && index >= 0; index--) {
		const candidate = userIndexes[index]
		if (candidate === 0) break
		if (estimateTokens(entries.slice(candidate).flatMap((entry) => entry.wire)) > keepRecentTokens) break
		start = candidate
	}
	return { summaryEntries: entries.slice(0, start), recentEntries: entries.slice(start) }
}

async function splitCompletedSteps(
	entries: PreparedStoredEntry[],
	budget: number,
	protectedMessages: OpenAI.Chat.ChatCompletionMessageParam[] = [],
	wireModel?: string,
) {
	const latestUser = entries.findLastIndex((entry) => entry.stored.role === "user")
	const kept = new Set<number>()
	if (latestUser >= 0) kept.add(latestUser)
	const protectedKeys = new Set(protectedMessages.map((message) => JSON.stringify(message)))
	for (const [index, entry] of entries.entries()) {
		if (entry.stored.role !== "user" || !protectedKeys.size) continue
		const matches = (messages: OpenAI.Chat.ChatCompletionMessageParam[]) =>
			messages.some((message) => protectedKeys.has(JSON.stringify(message)))
		// Compaction uses image placeholders, while the working request has resolved asset URLs and labels.
		if (
			matches(entry.wire) ||
			(entry.wire.some((message) => Array.isArray(message.content)) &&
				matches(await toWireMessages(entry.stored, { model: wireModel })))
		)
			kept.add(index)
	}

	// The newest completed exchange remains verbatim, even when it exceeds the preferred recent budget.
	const latestStep = entries.findLastIndex(
		(entry) => entry.stored.role === "assistant" && entry.stored.kind !== "summary",
	)
	if (latestStep >= 0) kept.add(latestStep)
	let tokens = estimateTokens([...kept].flatMap((index) => entries[index].wire))
	for (let index = entries.length - 1; index >= 0; index--) {
		if (kept.has(index)) continue
		const cost = estimateTokens(entries[index].wire)
		if (tokens + cost > budget) break
		kept.add(index)
		tokens += cost
	}
	const summaryEntries = entries.filter((_, index) => !kept.has(index))
	if (!summaryEntries.some((entry) => entry.stored.kind !== "summary"))
		throw new Error("No new completed exchanges to summarize; retain the existing summary")
	return { summaryEntries, recentEntries: entries.filter((_, index) => kept.has(index)) }
}

function positiveInteger(value: number | undefined): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined
}

function summaryTokenBudget(prompt: string, options: ContextCompactionOptions, minimum = 256): number {
	const desired = Math.max(minimum, Math.min(64_000, Math.floor(options.summaryMaxTokens ?? 8_000)))
	const contextWindow = positiveInteger(options.contextWindow)
	if (!contextWindow) return desired
	const promptTokens = estimateSafetyTextTokens(prompt) + MESSAGE_PROTOCOL_TOKENS * 2
	const safetyMargin = contextSafetyMargin(contextWindow)
	const available = contextWindow - promptTokens - safetyMargin
	if (available < minimum) {
		throw new Error(
			`Context compaction prompt is too large (${promptTokens} estimated tokens for a ${contextWindow}-token model)`,
		)
	}
	return Math.min(desired, available)
}

async function summarizeConversation(
	client: OpenAI,
	model: string,
	messages: OpenAI.Chat.ChatCompletionMessageParam[],
	signal: AbortSignal | undefined,
	options: ContextCompactionOptions,
): Promise<string> {
	const turns = messages
		.map(compactableLine)
		.filter((line): line is string => Boolean(line))
		.join("\n\n")
	if (!turns) throw new Error("Context compaction has no older turns to summarize")

	const prompt =
		llmString("compaction.prompt", { turns_json: jsonForPrompt(turns) }) +
		(options.currentRequest
			? "\nCurrent user request, supplied only to interpret the completed work: " +
				JSON.stringify(options.currentRequest)
			: "")
	const result = await createLoopProtectedChatCompletion(
		client,
		{
			model,
			messages: [
				{ role: "system", content: llmString("compaction.system") },
				{ role: "user", content: prompt },
			],
			max_tokens: summaryTokenBudget(`${llmString("compaction.system")}\n${prompt}`, options),
		},
		{ signal },
	)

	const summary = result.choices[0]?.message?.content?.trim() ?? ""
	if (!summary) throw new Error("Context compaction returned an empty summary")
	return summary
}

function hasStoredMessageBody(message: StoredCompactionMessage): boolean {
	return normalizeContent(message.content).parts.length > 0
}

function estimateTextTokens(text: string): number {
	return estimateTextTokensWithRatio(text, TEXT_BYTES_PER_TOKEN)
}

function estimateSafetyTextTokens(text: string): number {
	let tokens = 0
	for (const segment of text.matchAll(/\s+|[^\s]+/gu)) {
		const value = segment[0]
		const bytes = Buffer.byteLength(value, "utf8")
		if (bytes !== value.length) {
			// Byte-fallback tokenizers can spend one token per UTF-8 byte on unknown
			// scripts or symbols. Treat that as the upper bound.
			tokens += bytes
			continue
		}
		if (/^\s+$/u.test(value)) {
			tokens += Math.ceil(bytes / SAFETY_TEXT_BYTES_PER_TOKEN)
			continue
		}
		const ordinaryWord = value.length <= 32 && /^[A-Za-z]+(?:['-][A-Za-z]+)?[.,!?]?$/u.test(value)
		tokens += ordinaryWord ? Math.ceil(bytes / SAFETY_TEXT_BYTES_PER_TOKEN) : bytes
	}
	return Math.ceil(tokens)
}

function estimateTextTokensWithRatio(text: string, asciiBytesPerToken: number): number {
	let asciiBytes = 0
	let nonAsciiBytes = 0
	for (const character of text) {
		const codePoint = character.codePointAt(0) ?? 0
		const bytes = codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4
		if (bytes === 1) asciiBytes++
		else nonAsciiBytes += bytes
	}
	// Non-ASCII vocabularies vary much more than English prose. Budget one token
	// per two UTF-8 bytes while allowing ordinary ASCII to use the calibrated
	// chars-per-token ratio.
	return Math.ceil(asciiBytes / asciiBytesPerToken) + Math.ceil(nonAsciiBytes / 2)
}

function estimateStructuredTokens(value: unknown, estimator: (text: string) => number = estimateTextTokens): number {
	const serialized = JSON.stringify(value)
	return Math.ceil(estimator(serialized) * 1.5)
}

function estimateTokensWith(
	messages: OpenAI.Chat.ChatCompletionMessageParam[],
	estimator: (text: string) => number,
	imageTokens: number,
	videoTokens: number,
	audioTokens: number,
	messageProtocolTokens = MESSAGE_PROTOCOL_TOKENS,
): number {
	let tokens = 0
	for (const message of messages) {
		tokens += messageProtocolTokens
		if (typeof message.content === "string") {
			tokens += estimator(message.content)
		} else if (Array.isArray(message.content)) {
			for (const part of message.content) {
				if (typeof part !== "object" || part === null) continue
				if ("text" in part && typeof part.text === "string") tokens += estimator(part.text)
				else if ("image_url" in part) tokens += imageTokens
				else if ("video_url" in part) tokens += videoTokens
				else if ("input_audio" in part) tokens += audioTokens
			}
		}
	}
	return Math.ceil(tokens)
}

function jsonForPrompt(value: string): string {
	return JSON.stringify(value).replaceAll("<", "\\u003c").replaceAll(">", "\\u003e")
}

function compactableLine(message: OpenAI.Chat.ChatCompletionMessageParam): string | null {
	// Tool results are their own wire messages; keep them in the summary so
	// compacted history retains what tools returned.
	if (message.role === "tool") {
		const result = messageParamText(message).trim()
		return result ? `${llmString("compaction.role.tool")}: ${result}` : null
	}
	if (message.role !== "user" && message.role !== "assistant") return null
	let text = messageParamText(message)
		.replace(/<think>[\s\S]*?<\/think>/g, "")
		.replace(/<think>[\s\S]*/g, "")
		.trim()
	// Record the tools an assistant turn invoked so the summary keeps that context
	// even when the turn had no prose of its own.
	if (message.role === "assistant" && message.tool_calls && message.tool_calls.length > 0) {
		const tools = message.tool_calls
			.map((call) =>
				call.type === "function" ? `${call.function.name}(${call.function.arguments || "{}"})` : "tool",
			)
			.join("; ")
		const note = llmString("compaction.tool_calls", { tools })
		text = text ? `${text}\n${note}` : note
	}
	if (!text) return null
	const role = message.role === "user" ? llmString("compaction.role.user") : llmString("compaction.role.assistant")
	return `${role}: ${text}`
}
