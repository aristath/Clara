import { modelTestClient } from "../llm/http-test-support"
import { describe, expect, it, vi } from "vitest"
import type OpenAI from "openai"
import { executeToolCalls } from "./tool-execution"
import { toPlanningWireMessages, toWireMessages } from "./messages"
import { streamLoopProtectedChatCompletion } from "../llm/loop-protected-chat"
import type { ToolCallPart, ToolResultPart } from "@clara/shared"

vi.mock("./run-state", () => ({ emitChatActivity: vi.fn() }))
vi.mock("./tool-result-files", async (original) => ({
	...(await original<typeof import("./tool-result-files")>()),
	materializeToolResult: (input: { result: string }) => ({ contextResult: input.result }),
}))
vi.mock("./assets", () => ({ getAsset: vi.fn() }))

describe("malformed native tool-call recovery", () => {
	it.each(["current turn", "saved history", "planning history"])(
		"continues %s after rejecting malformed arguments without executing or changing the original call",
		async (source) => {
			const call: OpenAI.Chat.ChatCompletionChunk.Choice.Delta.ToolCall = {
				index: 0,
				id: "bad-shell",
				type: "function",
				function: { name: "run_shell", arguments: '{"command": "printf interrupted' },
			}
			const originalCall = structuredClone(call)
			const execute = vi.fn()
			const parts: (ToolCallPart | ToolResultPart)[] = []
			const results = await executeToolCalls({
				run: {} as Parameters<typeof executeToolCalls>[0]["run"],
				requestIndex: 1,
				toolCalls: [call],
				workspace: "/tmp",
				toolExposure: { visibleTools: () => [], isDiscoveryTool: () => false, execute },
				onParts: (emitted) => parts.push(...(emitted as (ToolCallPart | ToolResultPart)[])),
			})
			expect(execute).not.toHaveBeenCalled()
			expect(results[0].content).toMatch(/^Error:/)
			expect(parts[0]).toMatchObject({ type: "tool_call", args: originalCall.function!.arguments })
			expect(parts[1]).toMatchObject({ type: "tool_result", isError: true })
			const stored = { role: "assistant" as const, content: { version: 2, parts } }
			const history: OpenAI.Chat.ChatCompletionMessageParam[] =
				source === "current turn"
					? [
							{
								role: "assistant",
								content: "Attempted command",
								tool_calls: [call as OpenAI.Chat.ChatCompletionMessageToolCall],
							},
							...results,
						]
					: source === "saved history"
						? await toWireMessages(stored)
						: toPlanningWireMessages(stored)
			const originalHistory = structuredClone(history)
			const create = vi.fn((request: OpenAI.Chat.ChatCompletionCreateParamsStreaming) => {
				for (const message of request.messages) {
					if (message.role !== "assistant") continue
					for (const native of message.tool_calls ?? [])
						if (native.type === "function") JSON.parse(native.function.arguments)
				}
				return Promise.resolve({
					async *[Symbol.asyncIterator]() {
						await Promise.resolve()
						yield { choices: [{ index: 0, delta: { content: "Recovered" } }] }
					},
				})
			})
			const client = await modelTestClient(create)
			const output = []
			for await (const chunk of streamLoopProtectedChatCompletion(
				client,
				{ model: "default", messages: history, stream: true },
				{ loopGuard: false },
			))
				output.push(chunk)
			expect(output).toHaveLength(1)
			const sent = create.mock.calls[0][0].messages
			expect(sent.some((message) => message.role === "tool")).toBe(false)
			expect(JSON.stringify(sent)).toContain("run_shell")
			expect(JSON.stringify(sent)).toContain("interrupted")
			expect(JSON.stringify(sent)).toContain("Error:")
			expect(history).toEqual(originalHistory)
			expect(call).toEqual(originalCall)
		},
	)
})
