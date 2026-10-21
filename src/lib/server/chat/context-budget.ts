import type OpenAI from "openai"
import { errorMessage } from "@clara/shared"
import { messageReasoning } from "./message-projection"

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

export const UNKNOWN_MODEL_PLANNING_CONTEXT = 16_384

export function estimateTokens(messages: OpenAI.Chat.ChatCompletionMessageParam[]): number {
	let tokens = 0
	for (const message of messages) {
		tokens += MESSAGE_PROTOCOL_TOKENS
		tokens += estimateTextTokens(messageReasoning(message))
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

function positiveInteger(value: number | undefined): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined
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
		tokens += estimator(messageReasoning(message))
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
