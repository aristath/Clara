import { beforeEach, describe, expect, it, vi } from "vitest"
import type OpenAI from "openai"
import { executeToolCalls } from "./tool-execution"
import { TOOL_RESULT_LIMIT_CHARS } from "../tools/output-limit"

const mocks = vi.hoisted(() => ({
	callBuiltinTool: vi.fn(() => Promise.resolve("ok")),
	callMCPTool: vi.fn(() => Promise.resolve("mcp ok")),
	emitChatActivity: vi.fn(),
}))

vi.mock("../tools/registry", () => ({
	callBuiltinTool: mocks.callBuiltinTool,
}))

vi.mock("../integrations/mcp", () => ({
	callMCPTool: mocks.callMCPTool,
}))

vi.mock("./run-state", () => ({
	emitChatActivity: mocks.emitChatActivity,
}))

function toolCall(name: string): OpenAI.Chat.ChatCompletionChunk.Choice.Delta.ToolCall {
	return {
		id: `call-${name}`,
		index: 0,
		type: "function",
		function: { name, arguments: "{}" },
	}
}

describe("executeToolCalls", () => {
	beforeEach(() => {
		mocks.callBuiltinTool.mockReset()
		mocks.callBuiltinTool.mockResolvedValue("ok")
		mocks.callMCPTool.mockReset()
		mocks.callMCPTool.mockResolvedValue("mcp ok")
		mocks.emitChatActivity.mockReset()
	})

	it("keeps status tool traces visible", async () => {
		const onTrace = vi.fn()

		const messages = await executeToolCalls({
			run: {} as Parameters<typeof executeToolCalls>[0]["run"],
			requestIndex: 0,
			toolCalls: [toolCall("set_status")],
			workspace: "/tmp",
			toolContext: {},
			toolPermissionScope: { profile: "chat", settings: {} },
			mcpHandles: [],
			onTrace,
		})

		const trace = onTrace.mock.calls.map((call) => call[0] as string).join("")
		expect(trace).toContain("Tool call: `set_status`")
		expect(trace).toContain("Tool result: `set_status`")
		expect(messages).toEqual([{ role: "tool", tool_call_id: "call-set_status", content: "ok" }])
	})

	it("refuses tools denied by the active permission profile", async () => {
		const onTrace = vi.fn()

		const messages = await executeToolCalls({
			run: {} as Parameters<typeof executeToolCalls>[0]["run"],
			requestIndex: 0,
			toolCalls: [toolCall("run_shell")],
			workspace: "/tmp",
			toolContext: {},
			toolPermissionScope: {
				profile: "autonomy",
				settings: {
					toolPermissions: {
						profiles: {
							autonomy: { default: "allow", tools: { run_shell: "deny" } },
						},
					},
				},
			},
			mcpHandles: [],
			onTrace,
		})

		expect(mocks.callBuiltinTool).not.toHaveBeenCalledWith("run_shell", expect.anything(), expect.anything())
		expect(messages[0].content).toContain('Tool "run_shell" is denied for Autonomy')
	})

	it("omits oversized tool results before tracing or returning them", async () => {
		const oversized = "x".repeat(TOOL_RESULT_LIMIT_CHARS + 1)
		mocks.callBuiltinTool.mockResolvedValue(oversized)
		const onTrace = vi.fn()

		const messages = await executeToolCalls({
			run: {} as Parameters<typeof executeToolCalls>[0]["run"],
			requestIndex: 0,
			toolCalls: [toolCall("run_shell")],
			workspace: "/tmp",
			toolContext: {},
			toolPermissionScope: { profile: "chat", settings: {} },
			mcpHandles: [],
			onTrace,
		})

		expect(messages[0].content).toContain("Tool output omitted because it was too large.")
		expect(messages[0].content).not.toContain(oversized)
		const trace = onTrace.mock.calls.map((call) => call[0] as string).join("")
		expect(trace).toContain("Tool output omitted because it was too large.")
		expect(trace).not.toContain(oversized)
	})
})
