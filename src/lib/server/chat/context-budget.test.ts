import { describe, expect, it } from "vitest"
import {
	estimateTokens,
	estimateRequestTokens,
	estimateRequestSafetyTokens,
	resolvePlanningContextWindow,
	resolveEffectiveContextWindow,
	isContextSizeError,
} from "./context-budget"

describe("estimateTokens", () => {
	it("uses configured or discovered capacity before the unknown-model fallback", () => {
		expect(resolvePlanningContextWindow(4_096, 8_192)).toBe(4_096)
		expect(resolvePlanningContextWindow(0, undefined)).toBe(16_384)
	})
	it("counts text across plain and multipart chat messages", () => {
		expect(
			estimateTokens([
				{ role: "user", content: "hello" },
				{ role: "assistant", content: [{ type: "text", text: "world!" }] },
			]),
		).toBe(20)
	})

	it("includes tool definitions in request estimates", () => {
		const messages = [{ role: "user" as const, content: "hello" }]
		const tools = [
			{
				type: "function" as const,
				function: { name: "lookup", description: "x".repeat(350), parameters: { type: "object" } },
			},
		]
		expect(estimateRequestTokens(messages, tools)).toBeGreaterThan(estimateTokens(messages))
	})
	it("counts native reasoning with the same estimators as ordinary text", () => {
		const reasoning = "An open question about tomorrow. ".repeat(100)
		const native = [{ role: "assistant" as const, content: "", reasoning }]
		const text = [{ role: "assistant" as const, content: reasoning }]
		expect(estimateTokens(native)).toBe(estimateTokens(text))
		expect(estimateRequestTokens(native)).toBe(estimateRequestTokens(text))
		expect(estimateRequestSafetyTokens(native)).toBe(estimateRequestSafetyTokens(text))
	})

	it("budgets non-ASCII text and multimodal inputs conservatively", () => {
		const ascii = estimateTokens([{ role: "user", content: "a".repeat(100) }])
		const greek = estimateTokens([{ role: "user", content: "α".repeat(100) }])
		const image = estimateTokens([
			{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,x" } }] },
		])
		const video = estimateTokens([
			{
				role: "user",
				content: [{ type: "video_url", video_url: { url: "http://127.0.0.1/video.mp4" } }] as never,
			},
		])
		expect(greek).toBeGreaterThan(ascii)
		expect(image).toBeGreaterThanOrEqual(8_000)
		expect(video).toBeGreaterThanOrEqual(32_000)
	})

	it("uses a stricter estimate for the final dispatch guard than for planning", () => {
		const messages = [{ role: "user" as const, content: "ordinary prose ".repeat(1_000) }]
		expect(estimateRequestSafetyTokens(messages)).toBeGreaterThan(estimateRequestTokens(messages))
	})

	it("charges byte-fallback bounds for token-dense and non-ASCII input", () => {
		const punctuation = "!@#$%^&*()[]{}<>?/\\|;:".repeat(20)
		const identifiers = "abc123_def Q7z9p2 0xdeadbeef".repeat(20)
		const unicode = "alpha α🙂漢".repeat(50)
		expect(estimateRequestSafetyTokens([{ role: "user", content: punctuation }])).toBeGreaterThanOrEqual(
			Buffer.byteLength(punctuation, "utf8"),
		)
		expect(estimateRequestSafetyTokens([{ role: "user", content: identifiers }])).toBeGreaterThanOrEqual(
			Buffer.byteLength(identifiers, "utf8"),
		)
		expect(estimateRequestSafetyTokens([{ role: "user", content: unicode }])).toBeGreaterThanOrEqual(
			Buffer.byteLength(unicode, "utf8"),
		)
	})
})

describe("context-size error classification", () => {
	it.each([
		"maximum context length is 8192 tokens",
		"context_length_exceeded",
		"prompt is too long for this model",
		"input length exceeds the context window",
	])("recognizes provider overflow: %s", (message) => {
		expect(isContextSizeError(new Error(message))).toBe(true)
	})

	it.each(["context deadline exceeded", "context canceled", "failed to fetch context metadata"])(
		"does not mistake an unrelated context error for overflow: %s",
		(message) => {
			expect(isContextSizeError(new Error(message))).toBe(false)
		},
	)
})

describe("context capacity policy", () => {
	it("uses the discovered model window with an optional configured ceiling", () => {
		expect(resolveEffectiveContextWindow(0, 262_144)).toBe(262_144)
		expect(resolveEffectiveContextWindow(100_000, 262_144)).toBe(100_000)
		expect(resolveEffectiveContextWindow(300_000, 262_144)).toBe(262_144)
		expect(resolveEffectiveContextWindow(100_000, undefined)).toBe(100_000)
	})
})
