import { describe, expect, it } from "vitest"
import type { ChatRun } from "./run-state"
import { streamChatRun } from "./run-state"

function fakeRun(): ChatRun {
	return {
		id: "run-1",
		sessionId: "session-1",
		assistantMessageId: 42,
		abort: new AbortController(),
		streamEvents: [
			{ type: "text", text: "hello" },
			{ type: "context", usage: { model: "qwen", requestIndex: 1, totalTokens: 123 } },
			{ type: "text", text: " world" },
		],
		listeners: new Set(),
		status: "done",
		createdAt: 0,
		updatedAt: 0,
		persistedAt: 0,
		persistedLength: 0,
		assistantContent: "hello world",
		toolParts: [],
	}
}

describe("chat run streaming", () => {
	it("streams structured events only when requested", async () => {
		const response = streamChatRun(fakeRun(), true)

		await expect(response.text()).resolves.toContain('{"type":"context"')
		expect(response.headers.get("content-type")).toContain("application/x-ndjson")
	})

	it("falls back to legacy text streams for stale clients", async () => {
		const response = streamChatRun(fakeRun(), false)
		const body = await response.text()

		expect(body).toContain("hello")
		expect(body).toContain(" world")
		expect(body).toContain("\n__CONTEXT__:")
		expect(body).not.toContain('{"type":"text"')
		expect(response.headers.get("content-type")).toContain("text/plain")
	})
})
