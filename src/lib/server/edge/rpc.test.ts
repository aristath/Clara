import { testChatFiles, fixtureSession, fixtureMessage, fixtureSessionChange } from "../chat/file-test-support"
import { afterEach, describe, expect, it } from "vitest"
import type { Settings } from "$lib/types/settings"
import { emitActivity, resetActivityForTests } from "$lib/server/observability/activity"
import { dispatchPipeRpc, mobileSettingsSnapshot, sessionMessagePage } from "./rpc"
import { autonomySessionMetadata } from "$lib/server/chat/internal-sessions"

afterEach(() => resetActivityForTests())

describe("pipe read RPC", () => {
	it("pages the selected session from newest history first without crossing sessions", () => {
		const handle = testChatFiles()

		fixtureSession(handle, "selected", "Selected", 1, 1, null)
		fixtureSession(handle, "other", "Other", 1, 1, null)
		for (const content of ["one", "two", "three", "four"]) {
			fixtureMessage(handle, "selected", "user", content, 1)
		}
		fixtureMessage(handle, "other", "user", "private-other-session", 1)

		const latest = sessionMessagePage({ sessionId: "selected", limit: 2 }, handle)
		expect(latest).toMatchObject({
			sessionId: "selected",
			messages: [
				{ content: JSON.stringify({ version: 1, parts: [{ type: "text", text: "three" }] }) },
				{ content: JSON.stringify({ version: 1, parts: [{ type: "text", text: "four" }] }) },
			],
		})
		expect(latest.nextBeforeId).toEqual(3)
		const older = sessionMessagePage({ sessionId: "selected", limit: 2, beforeId: latest.nextBeforeId }, handle)
		expect(older).toMatchObject({
			messages: [
				{ content: JSON.stringify({ version: 1, parts: [{ type: "text", text: "one" }] }) },
				{ content: JSON.stringify({ version: 1, parts: [{ type: "text", text: "two" }] }) },
			],
			nextBeforeId: null,
		})
		expect(JSON.stringify([latest, older])).not.toContain("private-other-session")
	})

	it("uses the same raw non-empty transcript projection as the chat API", () => {
		const handle = testChatFiles()

		fixtureSession(handle, "selected", "Selected", 1, 1, null)
		fixtureMessage(handle, "selected", "user", "visible", 1)
		const summaryId = fixtureMessage(handle, "selected", "assistant", "summary", 2)
		handle.update("selected", (chat) => {
			chat.messages.find((m) => m.id === summaryId)!.kind = "summary"
		})
		fixtureMessage(handle, "selected", "assistant", "durable partial", 3, "streaming")
		fixtureMessage(handle, "selected", "assistant", '{"version":1,"parts":[]}', 4, "streaming")

		const page = sessionMessagePage({ sessionId: "selected" }, handle)

		expect(page.messages).toEqual([
			expect.objectContaining({
				content: JSON.stringify({ version: 1, parts: [{ type: "text", text: "visible" }] }),
			}),
			expect.objectContaining({
				content: JSON.stringify({ version: 1, parts: [{ type: "text", text: "durable partial" }] }),
			}),
		])
	})

	it("rejects missing sessions and unsafe history cursors", () => {
		const handle = testChatFiles()

		expect(() => sessionMessagePage({ sessionId: "missing" }, handle)).toThrow("session_not_found")
		fixtureSession(handle, "selected", "Selected", 1, 1, null)
		expect(() => sessionMessagePage({ sessionId: "selected", beforeId: 0 }, handle)).toThrow(
			"before_id_out_of_range",
		)
		expect(() => sessionMessagePage({ sessionId: "selected", limit: 201 }, handle)).toThrow("integer_out_of_range")
		expect(() => sessionMessagePage({ sessionId: "x".repeat(257) }, handle)).toThrow("session_id_too_long")
	})

	it("does not expose internal scheduled-chat transcripts", () => {
		const handle = testChatFiles()

		fixtureSession(handle, "scheduled", "Scheduled", 1, 1, null)
		fixtureSessionChange(handle, "scheduled", {
			meta: JSON.parse(JSON.stringify(autonomySessionMetadata("generic", "user-1"))),
			updated_at: 1,
		})
		fixtureMessage(handle, "scheduled", "user", "hidden", 1)

		expect(() => sessionMessagePage({ sessionId: "scheduled" }, handle)).toThrow("session_not_found")
	})

	it("returns a bounded tail of activity for the paired user", async () => {
		emitActivity({ type: "one" })
		emitActivity({ type: "two" })
		emitActivity({ type: "three" })

		const response = await dispatchPipeRpc("user-1", "activity.list", { sinceSeq: 0, limit: 2 })

		expect(response.ok).toBe(true)
		expect(response.result).toMatchObject({
			events: [{ type: "two" }, { type: "three" }],
		})
	})

	it("does not return another user's activity", async () => {
		emitActivity({ type: "llm.token", userId: "user-1", text: "mine" })
		emitActivity({ type: "llm.token", userId: "user-2", text: "theirs" })

		const response = await dispatchPipeRpc("user-1", "activity.list", { sinceSeq: 0, limit: 10 })
		expect(JSON.stringify(response.result)).toContain("mine")
		expect(JSON.stringify(response.result)).not.toContain("theirs")
	})

	it("rejects invalid parameters without throwing onto the socket", async () => {
		const response = await dispatchPipeRpc("user-1", "activity.list", { limit: 501 })

		expect(response).toEqual({ ok: false, error: "integer_out_of_range" })
	})

	it("rejects a method outside the allowlist", async () => {
		const response = await dispatchPipeRpc("user-1", "settings.raw" as never, {})

		expect(response).toEqual({ ok: false, error: "unknown_rpc_method" })
	})
})

describe("mobile settings projection", () => {
	it("keeps useful settings but never returns secret values", () => {
		const settings = {
			llmBaseUrl: "http://router/v1",
			llmApiKey: "top-secret",
			defaultModel: "clara",
			mcpServers: [
				{
					name: "private",
					transport: "http",
					url: "https://mcp.example",
					headers: { Authorization: "Bearer secret", "X-Label": "okay" },
					env: { API_TOKEN: "hidden", MODE: "safe" },
				},
			],
			memoryStore: { mem0: { embeddingApiKey: "embed-secret", embeddingModel: "local" } },
			contextSize: 32768,
			workspace: "/workspace",
		} as Settings

		const snapshot = mobileSettingsSnapshot(settings)
		const encoded = JSON.stringify(snapshot)

		expect(encoded).not.toContain("top-secret")
		expect(encoded).not.toContain("Bearer secret")
		expect(encoded).not.toContain("hidden")
		expect(encoded).not.toContain("embed-secret")
		expect(snapshot).toMatchObject({
			defaultModel: "clara",
			contextSize: 32768,
			userPreferences: { workspace: "/workspace" },
			device: {
				contextSize: 32768,
				llmBaseUrl: "http://router/v1",
				llmApiKeyConfigured: true,
				defaultModel: "clara",
			},
		})
	})
})
