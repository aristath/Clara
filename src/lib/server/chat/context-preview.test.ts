import { beforeEach, expect, it, vi } from "vitest"
import type { ChatExecutionContext } from "./context"
import { prepareChatExecutionContext } from "./context"
import { previewChatContext } from "./context-preview"
import { TOOL_RECOVERY_INSTRUCTIONS } from "./tool-checkpoints"
import { workingContextSuffix } from "./working-context"

vi.mock("./context", () => ({ prepareChatExecutionContext: vi.fn() }))
vi.mock("./working-context", () => ({ workingContextSuffix: vi.fn() }))
vi.mock("./goals", () => ({ goalContext: () => "Current goal" }))
vi.mock("../tools/jobs/runtime-store", () => ({ getToolJobStore: () => undefined }))
const release = vi.fn(() => Promise.resolve())
const create = vi.fn()
const tools = [{ type: "function" as const, function: { name: "test_tool", parameters: { type: "object" } } }]
beforeEach(() => {
	vi.clearAllMocks()
	vi.mocked(workingContextSuffix).mockResolvedValue("Fresh presence\nAvailable tools\nMemory vocabulary")
	vi.mocked(prepareChatExecutionContext).mockResolvedValue({
		settings: { defaultModel: "model", contextSize: 32768, presenceContextMessages: 2 },
		modelContextWindow: 32768,
		effectiveTemperature: 0.3,
		effectiveReasoningEffort: "off",
		roomPrompt: "Old room",
		systemMessages: [{ role: "system", content: "SOUL\nShortcodes\nUSER\nMemory\nEvents\n\nOld room" }],
		cleanMessages: [
			{ role: "user", content: "[COMPACTED]\nGist\n[clara_source]" },
			{ role: "assistant", content: "Previous answer" },
		],
		mcpLease: { release },
		toolExposure: { visibleTools: () => tools },
		client: { chat: { completions: { create } } },
	} as unknown as ChatExecutionContext)
})
it("uses the shared context and request projection, retains ordered content and tools, and never generates a reply", async () => {
	const signal = new AbortController().signal
	const preview = await previewChatContext("chat", signal, "agent", 0.7)
	expect(prepareChatExecutionContext).toHaveBeenCalledWith({
		sessionId: "chat",
		messages: [],
		agentId: "agent",
		temperature: 0.7,
		signal,
	})
	expect(preview.source).toBe("preview")
	expect(preview.request.messages).toEqual([
		{
			role: "system",
			content: `SOUL\nShortcodes\nUSER\nMemory\nEvents\n\n${TOOL_RECOVERY_INSTRUCTIONS}\n\nFresh presence\nAvailable tools\nMemory vocabulary\n\nCurrent goal`,
		},
		{ role: "user", content: "[COMPACTED]\nGist\n[clara_source]" },
		{ role: "assistant", content: "Previous answer" },
	])
	expect(preview.request).toMatchObject({
		model: "model",
		temperature: 0.3,
		tools,
		chat_template_kwargs: { enable_thinking: false },
		stream: true,
	})
	expect(release).toHaveBeenCalledOnce()
	expect(create).not.toHaveBeenCalled()
})
it("releases context resources even when preview assembly fails", async () => {
	vi.mocked(workingContextSuffix).mockRejectedValue(new Error("Preview failed"))
	await expect(previewChatContext("chat", new AbortController().signal)).rejects.toThrow("Preview failed")
	expect(release).toHaveBeenCalledOnce()
	expect(create).not.toHaveBeenCalled()
})
