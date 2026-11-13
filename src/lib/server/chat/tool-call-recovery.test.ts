import { modelTestClient } from "../llm/http-test-support"
import { describe, expect, it, vi } from "vitest"
import type OpenAI from "openai"
import { toPlanningWireMessages, toWireMessages } from "./messages"
import { streamLoopProtectedChatCompletion } from "../llm/loop-protected-chat"
import type { ToolCallPart, ToolResultPart } from "../../../../apps/clara-ui/src/browser/index.js"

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
			// Native chat argument/dispatch tests prove rejection without an
			// action. Here exercise replay of the retained malformed call and error.
			const diagnostic = "Error: Malformed tool arguments"
			const parts: (ToolCallPart | ToolResultPart)[] = [
				{ type: "tool_call", id: call.id!, name: "run_shell", args: originalCall.function!.arguments! },
				{ type: "tool_result", id: call.id!, name: "run_shell", result: diagnostic, isError: true },
			]
			const results = [{ role: "tool" as const, tool_call_id: call.id!, content: diagnostic }]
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
