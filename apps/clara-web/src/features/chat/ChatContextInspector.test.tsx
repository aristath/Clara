// @vitest-environment jsdom
import { act } from "react"
import { QueryClient, QueryClientProvider } from "@tanstack/react-query"
import { afterEach, expect, it, vi } from "vitest"
import { renderUi, type RenderResult } from "@/test/render"
import { clara } from "@/client"
import { ChatContextInspector } from "./ChatContextInspector"

let view: RenderResult
let client: QueryClient
afterEach(() => {
	view?.unmount()
	client?.clear()
	vi.restoreAllMocks()
})
it("displays the full ordered request verbatim, including media, tool calls and controls", async () => {
	const original = "SOUL\n<shortcodes>never hide these</shortcodes>\nPresence\n" + "full context ".repeat(2000)
	vi.spyOn(clara.sessions, "context").mockResolvedValue({
		snapshot: {
			source: "sent",
			capturedAt: 100,
			requestIndex: 2,
			request: {
				model: "model",
				messages: [
					{ role: "system", content: original },
					{
						role: "user",
						content: [
							{ type: "text", text: "[COMPACTED]\n[clara_source]" },
							{ type: "image_url", image_url: { url: "data:image/png;base64,complete" } },
						],
					},
					{
						role: "assistant",
						content: null,
						tool_calls: [{ id: "call", type: "function", function: { name: "inspect", arguments: "{}" } }],
					},
					{ role: "tool", tool_call_id: "call", content: "Full result" },
				],
				tools: [{ type: "function", function: { name: "inspect", parameters: { type: "object" } } }],
				max_tokens: 1234,
			},
		},
	})
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
	view = await renderUi(
		<QueryClientProvider client={client}>
			<ChatContextInspector sessionId="chat" temperature={0.7} onClose={() => undefined} />
		</QueryClientProvider>,
	)
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 30))
	})
	const text = document.body.textContent
	expect([...document.querySelectorAll("h3")].map((h) => h.textContent)).toEqual([
		"1 · system",
		"2 · user",
		"3 · assistant",
		"4 · tool",
		"Tool definitions · 1",
		"Request controls",
	])
	expect(document.querySelector(".context-inspector-text")!.textContent).toBe(original)
	expect([...document.querySelectorAll(".context-inspector-text")].map((node) => node.textContent)).toContain(
		"[COMPACTED]\n[clara_source]",
	)
	expect(text).toContain("[COMPACTED]")
	expect(text).toContain("data:image/png;base64,complete")
	expect(text).toContain('"tool_calls"')
	expect(text).toContain("Full result")
	expect(text).toContain('"max_tokens": 1234')
	expect(document.querySelector("shortcodes")).toBeNull()
})
