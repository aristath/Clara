import { contextFrameFixture } from "./context-frame-test-support"
import { createSystemContextFrame } from "./system-context"
import { beforeEach, expect, it, vi } from "vitest"
import type { ChatExecutionContext } from "./context"
import { prepareChatExecutionContext } from "./context"
import { previewChatContext } from "./context-preview"

vi.mock("./context", () => ({ prepareChatExecutionContext: vi.fn() }))
vi.mock("../tools/jobs/runtime-store", () => ({ getToolJobStore: () => undefined }))
const release = vi.fn(() => Promise.resolve())
const create = vi.fn()
const tools = [{ type: "function" as const, function: { name: "test_tool", parameters: { type: "object" } } }]
beforeEach(() => {
	vi.clearAllMocks()

	vi.mocked(prepareChatExecutionContext).mockResolvedValue({
		settings: { defaultModel: "model", contextSize: 32768, presenceContextMessages: 2 },
		modelContextWindow: 32768,
		effectiveTemperature: 0.3,
		effectiveReasoningEffort: "off",
		contextFrame: contextFrameFixture("Shared rendered system context", "", "", {
			kind: "default",
			path: "fixture/CONTEXT.md",
			sha256: "abc",
		}),
		systemMessages: [{ role: "system", content: "SOUL\nTool instructions\nUSER\nMemory\nEvents\n\nOld room" }],
		cleanMessages: [
			{ role: "user", content: "[COMPACTED]\nGist\n[clara_source]" },
			{ role: "assistant", content: "Previous answer" },
		],
		mcpLease: { release },
		toolExposure: { visibleTools: () => tools },
		client: { baseURL: "http://unused.invalid/v1", apiKey: "test", priority: "normal" },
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
	expect(preview.template).toEqual({ kind: "default", path: "fixture/CONTEXT.md", sha256: "abc" })
	expect(preview.request.messages).toEqual([
		{
			role: "system",
			content: "Shared rendered system context",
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
	vi.mocked(prepareChatExecutionContext).mockResolvedValueOnce({
		...(await prepareChatExecutionContext({ messages: [], signal: new AbortController().signal })),
		contextFrame: createSystemContextFrame({
			template: {
				text: "{{UNKNOWN}}{{CHAT_MESSAGES}}",
				source: { kind: "default", path: "fixture", sha256: "abc" },
			},
		}),
	})
	await expect(previewChatContext("chat", new AbortController().signal)).rejects.toThrow("Unknown placeholder")
	expect(release).toHaveBeenCalledOnce()
	expect(create).not.toHaveBeenCalled()
})
