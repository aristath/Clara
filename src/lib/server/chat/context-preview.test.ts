import { beforeEach, expect, it, vi } from "vitest"
import { domainQueryAsync } from "../core/domain-client"
import { ContextTemplateError } from "./context-template"
import { previewChatContext } from "./context-preview"

vi.mock("../core/domain-client", () => ({ domainQueryAsync: vi.fn() }))
beforeEach(() => vi.clearAllMocks())

// Ordered content, tool schemas, no inference, and lease recovery are checked
// against the actual native owner in domains/chat_warm_test.go.
it("forwards preview inputs and cancellation to the native context owner", async () => {
	const snapshot = { source: "preview", capturedAt: 123, request: { model: "selected-model", messages: [] } }
	vi.mocked(domainQueryAsync).mockResolvedValue({ result: snapshot })
	const signal = new AbortController().signal
	expect(await previewChatContext("chat", signal, "agent", 0.7)).toBe(snapshot)
	expect(domainQueryAsync).toHaveBeenCalledWith(
		{
			domain: "chat-background",
			command: "preview-context",
			body: { sessionId: "chat", messages: [], agentId: "agent", temperature: 0.7 },
		},
		undefined,
		signal,
	)
})

it("preserves template errors and other native preparation failures", async () => {
	vi.mocked(domainQueryAsync).mockResolvedValueOnce({
		result: null,
		error: "Invalid context template: Unknown placeholder",
	})
	await expect(previewChatContext("chat", new AbortController().signal)).rejects.toBeInstanceOf(ContextTemplateError)
	vi.mocked(domainQueryAsync).mockResolvedValueOnce({ result: null, error: "Storage unavailable" })
	await expect(previewChatContext("chat", new AbortController().signal)).rejects.toThrow("Storage unavailable")
})

it("requests actual tokenization only when asked", async () => {
	vi.mocked(domainQueryAsync).mockResolvedValue({ result: { tokenCount: { tokens: 123 } } })
	const signal = new AbortController().signal
	await previewChatContext("inactive", signal, undefined, undefined, true)
	expect(domainQueryAsync).toHaveBeenCalledWith(
		{
			domain: "chat-background",
			command: "preview-context",
			body: {
				sessionId: "inactive",
				messages: [],
				agentId: undefined,
				temperature: undefined,
				countTokens: true,
			},
		},
		undefined,
		signal,
	)
})
