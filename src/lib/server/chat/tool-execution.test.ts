import { describe, expect, it, vi } from "vitest"
import type OpenAI from "openai"
import { executeToolCalls } from "./tool-execution"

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
	it("hides avatar expression inventory calls and results from token traces", async () => {
		const onTrace = vi.fn()

		const messages = await executeToolCalls({
			run: {} as Parameters<typeof executeToolCalls>[0]["run"],
			requestIndex: 0,
			toolCalls: [toolCall("avatar_list_expressions")],
			workspace: "/tmp",
			toolContext: {},
			toolPermissionScope: { profile: "chat", settings: {} },
			mcpHandles: [],
			onTrace,
		})

		expect(onTrace).not.toHaveBeenCalled()
		expect(mocks.callBuiltinTool).toHaveBeenCalledWith("avatar_list_expressions", {}, {})
		expect(mocks.emitChatActivity).toHaveBeenCalledWith(
			expect.anything(),
			"tool.call.started",
			expect.objectContaining({
				name: "avatar_list_expressions",
			}),
		)
		expect(mocks.emitChatActivity).toHaveBeenCalledWith(
			expect.anything(),
			"tool.call.finished",
			expect.objectContaining({
				name: "avatar_list_expressions",
				result: "ok",
			}),
		)
		expect(messages).toEqual([{ role: "tool", tool_call_id: "call-avatar_list_expressions", content: "ok" }])
	})

	it("keeps non-inventory avatar tool traces visible", async () => {
		const onTrace = vi.fn()

		await executeToolCalls({
			run: {} as Parameters<typeof executeToolCalls>[0]["run"],
			requestIndex: 0,
			toolCalls: [toolCall("avatar_set_expression")],
			workspace: "/tmp",
			toolContext: {},
			toolPermissionScope: { profile: "chat", settings: {} },
			mcpHandles: [],
			onTrace,
		})

		const trace = onTrace.mock.calls.map((call) => call[0] as string).join("")
		expect(trace).toContain("Tool call: `avatar_set_expression`")
		expect(trace).toContain("Tool result: `avatar_set_expression`")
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
})
