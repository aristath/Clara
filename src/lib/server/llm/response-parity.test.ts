import { it, expect, vi } from "vitest"
import { readFileSync } from "node:fs"
const mocks = vi.hoisted(() => ({ activity: vi.fn(), text: vi.fn(), stream: vi.fn() }))
vi.mock("../chat/run-state", () => ({
	emitChatActivity: mocks.activity,
	emitRunContextUsage: vi.fn(),
	emitRunText: mocks.text,
	beginRunAttempt: () => 0,
	retryRunAttempt: vi.fn(),
}))
vi.mock("./loop-protected-chat", () => ({ streamLoopProtectedChatCompletion: mocks.stream }))
import { streamAssistantTurn as current } from "../chat/assistant-turn"
it("preserves chat-turn results, exact diagnostics and emitted text", async () => {
	vi.spyOn(Date, "now").mockReturnValue(2000)
	const cases = JSON.parse(readFileSync("packages/llm-response/testdata/chat-turns.json", "utf8")) as {
		chunks: unknown[]
		value: unknown
	}[]
	for (const { chunks, value } of cases) {
		mocks.activity.mockClear()
		mocks.text.mockClear()
		mocks.stream.mockImplementation(() => ({
			async *[Symbol.asyncIterator]() {
				await Promise.resolve()
				yield* structuredClone(chunks)
			},
		}))
		const abort = new AbortController()
		const run = {
			id: "r",
			userId: "user-1",
			sessionId: "",
			assistantMessageId: 0,
			assistantMessageCreatedAt: 1000,
			rootAssistantMessageId: 0,
			abort,
			steeringQueue: [],
			streamEvents: [],
			listeners: new Set(),
			status: "running",
			assistantContent: "",
			toolParts: [],
			pendingMessageEvents: [],
			pendingMessageFlush: null,
		}
		const result = await current({
			run: run as never,
			client: {} as never,
			model: "fixture",
			messages: [],
			tools: [],
			requestIndex: 1,
			signal: abort.signal,
			tokenSeq: 0,
		})
		expect(mocks.text.mock.calls.every((call) => call[0] === run)).toBe(true)
		expect(
			JSON.parse(
				JSON.stringify({
					result,
					activity: mocks.activity.mock.calls,
					text: mocks.text.mock.calls.map((call) => call[1] as string).join(""),
				}),
			),
		).toEqual(value)
	}
})
