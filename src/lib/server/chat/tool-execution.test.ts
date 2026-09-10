import { beforeEach, describe, expect, it, vi } from "vitest"
import type OpenAI from "openai"
import { executeToolCalls } from "./tool-execution"
import type { ToolExposure } from "./tool-exposure"

const mocks = vi.hoisted(() => ({
	emitChatActivity: vi.fn(),
	materializeToolResult: vi.fn(),
}))

vi.mock("./run-state", () => ({
	emitChatActivity: mocks.emitChatActivity,
}))

vi.mock("./tool-result-files", () => ({
	materializeToolResult: mocks.materializeToolResult,
}))

function toolCall(name: string): OpenAI.Chat.ChatCompletionChunk.Choice.Delta.ToolCall {
	return {
		id: `call-${name}`,
		index: 0,
		type: "function",
		function: { name, arguments: "{}" },
	}
}

function exposure(input: { result?: string; discovery?: boolean; error?: Error } = {}): ToolExposure {
	return {
		visibleTools: () => [],
		isDiscoveryTool: () => input.discovery ?? false,
		execute: vi.fn(() => (input.error ? Promise.reject(input.error) : Promise.resolve(input.result ?? "ok"))),
	}
}

describe("executeToolCalls", () => {
	beforeEach(() => {
		mocks.emitChatActivity.mockReset()
		mocks.materializeToolResult.mockImplementation((input: { result: string }) =>
			Promise.resolve({ contextResult: input.result, file: null }),
		)
	})

	it("keeps status tool traces visible", async () => {
		const onTrace = vi.fn()

		const messages = await executeToolCalls({
			run: {} as Parameters<typeof executeToolCalls>[0]["run"],
			requestIndex: 0,
			toolCalls: [toolCall("set_status")],
			workspace: "/tmp",
			toolExposure: exposure(),
			onTrace,
		})

		const trace = onTrace.mock.calls.map((call) => call[0] as string).join("")
		expect(trace).toContain("Tool call: `set_status`")
		expect(trace).toContain("Tool result: `set_status`")
		expect(messages).toEqual([{ role: "tool", tool_call_id: "call-set_status", content: "ok" }])
	})

	it("executes discovery tools without falling through to the operational registries", async () => {
		const toolExposure = exposure({ result: "Tool revealed", discovery: true })

		const messages = await executeToolCalls({
			run: {} as Parameters<typeof executeToolCalls>[0]["run"],
			requestIndex: 0,
			toolCalls: [toolCall("capability_tool_reveal")],
			workspace: "/tmp",
			toolExposure,
		})

		expect(toolExposure.execute).toHaveBeenCalledWith("capability_tool_reveal", {})
		expect(messages[0].content).toBe("Tool revealed")
		expect(mocks.emitChatActivity).toHaveBeenCalledWith(expect.anything(), "capability.discovery.started", {
			name: "capability_tool_reveal",
		})
		expect(mocks.emitChatActivity).toHaveBeenCalledWith(expect.anything(), "capability.discovery.finished", {
			name: "capability_tool_reveal",
			error: undefined,
		})
	})

	it("emits structured parts and traces in exact execution chronology", async () => {
		const timeline: string[] = []

		await executeToolCalls({
			run: {} as Parameters<typeof executeToolCalls>[0]["run"],
			requestIndex: 0,
			toolCalls: [toolCall("first"), toolCall("second")],
			workspace: "/tmp",
			toolExposure: exposure(),
			onPart: (part) => timeline.push(`part:${part.type}:${part.name}`),
			onTrace: (trace) => {
				const match = /Tool (call|result): `([^`]+)`/.exec(trace)
				timeline.push(`trace:${match?.[1]}:${match?.[2]}`)
			},
		})

		expect(timeline).toEqual([
			"part:tool_call:first",
			"trace:call:first",
			"part:tool_result:first",
			"trace:result:first",
			"part:tool_call:second",
			"trace:call:second",
			"part:tool_result:second",
			"trace:result:second",
		])
	})

	it("refuses tools denied by the active permission profile", async () => {
		const onTrace = vi.fn()

		const messages = await executeToolCalls({
			run: {} as Parameters<typeof executeToolCalls>[0]["run"],
			requestIndex: 0,
			toolCalls: [toolCall("run_shell")],
			workspace: "/tmp",
			toolExposure: exposure({ error: new Error('Tool "run_shell" is denied for Autonomy.') }),
			onTrace,
		})

		expect(messages[0].content).toContain('Tool "run_shell" is denied for Autonomy')
	})

	it("materializes tool results before persisting, tracing, or returning them", async () => {
		const oversized = "x".repeat(70_000)
		const onTrace = vi.fn()
		mocks.materializeToolResult.mockResolvedValueOnce({
			contextResult: "Saved at @/tool-results/result.txt",
			file: { path: "@/tool-results/result.txt" },
		})
		const run = { sessionId: "s1", assistantMessageId: 42 } as Parameters<typeof executeToolCalls>[0]["run"]

		const messages = await executeToolCalls({
			run,
			requestIndex: 0,
			toolCalls: [toolCall("run_shell")],
			workspace: "/tmp",
			toolExposure: exposure({ result: oversized }),
			onTrace,
		})

		expect(mocks.materializeToolResult).toHaveBeenCalledWith({
			sessionId: "s1",
			messageId: 42,
			toolCallId: "call-run_shell",
			result: oversized,
		})
		expect(messages[0].content).toContain("Saved at @/tool-results/result.txt")
		expect(messages[0].content).not.toContain(oversized)
		const trace = onTrace.mock.calls.map((call) => call[0] as string).join("")
		expect(trace).toContain("Saved at @/tool-results/result.txt")
		expect(trace).not.toContain(oversized)
	})

	it("keeps the exact result inline when materialization itself fails", async () => {
		const exact = "completed side effect and returned this exact value"
		mocks.materializeToolResult.mockRejectedValueOnce(new Error("storage unavailable"))
		const messages = await executeToolCalls({
			run: {} as Parameters<typeof executeToolCalls>[0]["run"],
			requestIndex: 0,
			toolCalls: [toolCall("run_shell")],
			workspace: "/tmp",
			toolExposure: exposure({ result: exact }),
		})
		expect(messages).toEqual([{ role: "tool", tool_call_id: "call-run_shell", content: exact }])
	})
})
