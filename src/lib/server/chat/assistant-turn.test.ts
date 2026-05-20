import { beforeEach, describe, expect, it, vi } from "vitest"
import type OpenAI from "openai"
import type { ChatRun } from "./run-state"

const mocks = vi.hoisted(() => ({
	emitChatActivity: vi.fn(),
	emitRun: vi.fn(),
	maybePersistAssistant: vi.fn(),
	streamLoopProtectedChatCompletion: vi.fn(),
}))

vi.mock("./run-state", () => ({
	emitChatActivity: mocks.emitChatActivity,
	emitRun: mocks.emitRun,
	maybePersistAssistant: mocks.maybePersistAssistant,
}))

vi.mock("../llm/loop-protected-chat", () => ({
	streamLoopProtectedChatCompletion: mocks.streamLoopProtectedChatCompletion,
}))

function fakeRun(sessionId = ""): ChatRun {
	return {
		id: "run-1",
		sessionId,
		assistantMessageId: sessionId ? 1 : 0,
		abort: new AbortController(),
		chunks: [],
		listeners: new Set(),
		status: "running",
		createdAt: 1000,
		updatedAt: 1000,
		persistedAt: 1000,
		persistedLength: 0,
		assistantContent: "",
	}
}

function chunkStream(chunks: unknown[]) {
	return {
		async *[Symbol.asyncIterator]() {
			for (const chunk of chunks) yield chunk
		},
	}
}

describe("streamAssistantTurn", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("renders provider thinking deltas as think blocks", async () => {
		mocks.streamLoopProtectedChatCompletion.mockReturnValue(chunkStream([
			{ choices: [{ index: 0, delta: { thinking: "ponder" } }] },
			{ choices: [{ index: 0, delta: { content: "answer" } }] },
		]))
		const { streamAssistantTurn } = await import("./assistant-turn")

		const result = await streamAssistantTurn({
			run: fakeRun(),
			client: {} as OpenAI,
			model: "model",
			messages: [{ role: "user", content: "hi" }],
			tools: [],
			requestIndex: 1,
			signal: new AbortController().signal,
			tokenSeq: 0,
			contentPrefix: "",
		})

		expect(result.emittedContent).toBe("<think>ponder</think>answer")
		expect(mocks.emitRun.mock.calls.map((call) => call[1]).join("")).toBe("<think>ponder</think>answer")
	})

	it("closes an open think block before appending the loop retry marker", async () => {
		mocks.streamLoopProtectedChatCompletion.mockImplementation((_client, _params, options) => {
			return {
				async *[Symbol.asyncIterator]() {
					yield { choices: [{ index: 0, delta: { reasoning_content: "looping" } }] }
					await options.onLoopDetected?.(new Error("loop"), 0, { willRetry: true })
					yield { choices: [{ index: 0, delta: { content: "recovered" } }] }
				},
			}
		})
		const { streamAssistantTurn } = await import("./assistant-turn")
		const result = await streamAssistantTurn({
			run: fakeRun(),
			client: {} as OpenAI,
			model: "model",
			messages: [{ role: "user", content: "hi" }],
			tools: [],
			requestIndex: 1,
			signal: new AbortController().signal,
			tokenSeq: 0,
			contentPrefix: "",
		})

		expect(result.emittedContent).toBe("<think>looping</think>\n\n[loop detected; retrying response]\n\nrecovered")
	})

	it("updates persistent assistant content while streaming", async () => {
		mocks.streamLoopProtectedChatCompletion.mockReturnValue(chunkStream([
			{ choices: [{ index: 0, delta: { content: "hello" } }] },
		]))
		const { streamAssistantTurn } = await import("./assistant-turn")
		const run = fakeRun("session-1")

		await streamAssistantTurn({
			run,
			client: {} as OpenAI,
			model: "model",
			messages: [{ role: "user", content: "hi" }],
			tools: [],
			requestIndex: 1,
			signal: new AbortController().signal,
			tokenSeq: 0,
			contentPrefix: "prefix ",
		})

		expect(mocks.maybePersistAssistant).toHaveBeenCalledWith(run, "prefix hello")
	})

	it("emits context usage metadata without adding it to assistant content", async () => {
		mocks.streamLoopProtectedChatCompletion.mockReturnValue(chunkStream([
			{ choices: [{ index: 0, delta: { content: "ok" } }] },
			{ choices: [], usage: { prompt_tokens: 17, completion_tokens: 2, total_tokens: 19 } },
		]))
		const { streamAssistantTurn } = await import("./assistant-turn")
		const run = fakeRun()

		const result = await streamAssistantTurn({
			run,
			client: {} as OpenAI,
			model: "qwen",
			messages: [{ role: "user", content: "hi" }],
			tools: [],
			requestIndex: 1,
			signal: new AbortController().signal,
			tokenSeq: 0,
			contentPrefix: "",
		})

		expect(result.emittedContent).toBe("ok")
		expect(result.lastUsageTokens).toBe(19)
		const marker = mocks.emitRun.mock.calls.map((call) => String(call[1])).find((chunk) => chunk.includes("__CONTEXT__:"))
		expect(marker).toBeTruthy()
		const payload = marker!.slice(marker!.indexOf("__CONTEXT__:") + "__CONTEXT__:".length).trim()
		expect(JSON.parse(Buffer.from(payload, "base64").toString("utf8"))).toEqual({
			model: "qwen",
			requestIndex: 1,
			promptTokens: 17,
			completionTokens: 2,
			totalTokens: 19,
		})
	})
})
