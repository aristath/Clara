import { afterEach, describe, expect, it } from "vitest"
import { createSessionsDb } from "$lib/server/core/user-db"
import type { Settings } from "$lib/types/settings"
import { emitActivity, resetActivityForTests } from "$lib/server/observability/activity"
import { dispatchPipeRpc, mobileSettingsSnapshot, sessionMessagePage } from "./rpc"
import { autonomySessionMetadata } from "$lib/server/chat/internal-sessions"

afterEach(() => resetActivityForTests())

describe("pipe read RPC", () => {
	it("pages the selected session from newest history first without crossing sessions", () => {
		const handle = createSessionsDb(":memory:")
		try {
			handle.stmts.insertSession.run("selected", "Selected", 1, 1, null)
			handle.stmts.insertSession.run("other", "Other", 1, 1, null)
			for (const content of ["one", "two", "three", "four"]) {
				handle.stmts.insertMessage.run("selected", "user", content, 1)
			}
			handle.stmts.insertMessage.run("other", "user", "private-other-session", 1)

			const latest = sessionMessagePage({ sessionId: "selected", limit: 2 }, handle.db)
			expect(latest).toMatchObject({
				sessionId: "selected",
				messages: [{ content: "three" }, { content: "four" }],
			})
			expect(latest.nextBeforeId).toEqual(3)
			const older = sessionMessagePage(
				{ sessionId: "selected", limit: 2, beforeId: latest.nextBeforeId },
				handle.db,
			)
			expect(older).toMatchObject({
				messages: [{ content: "one" }, { content: "two" }],
				nextBeforeId: null,
			})
			expect(JSON.stringify([latest, older])).not.toContain("private-other-session")
		} finally {
			handle.db.close()
		}
	})

	it("uses the same raw non-empty transcript projection as the chat API", () => {
		const handle = createSessionsDb(":memory:")
		try {
			handle.stmts.insertSession.run("selected", "Selected", 1, 1, null)
			handle.stmts.insertMessage.run("selected", "user", "visible", 1)
			handle.db
				.prepare(
					`INSERT INTO messages (session_id, role, content, kind, state, finalized_at, created_at)
					 VALUES ('selected', 'assistant', 'summary', 'summary', 'final', 2, 2)`,
				)
				.run()
			handle.stmts.insertStreamingMessage.run("selected", "assistant", "durable partial", 3)
			handle.stmts.insertStreamingMessage.run("selected", "assistant", '{"version":1,"parts":[]}', 4)

			const page = sessionMessagePage({ sessionId: "selected" }, handle.db)

			expect(page.messages).toEqual([
				expect.objectContaining({ content: "visible" }),
				expect.objectContaining({ content: "durable partial" }),
			])
		} finally {
			handle.db.close()
		}
	})

	it("rejects missing sessions and unsafe history cursors", () => {
		const handle = createSessionsDb(":memory:")
		try {
			expect(() => sessionMessagePage({ sessionId: "missing" }, handle.db)).toThrow("session_not_found")
			handle.stmts.insertSession.run("selected", "Selected", 1, 1, null)
			expect(() => sessionMessagePage({ sessionId: "selected", beforeId: 0 }, handle.db)).toThrow(
				"before_id_out_of_range",
			)
			expect(() => sessionMessagePage({ sessionId: "selected", limit: 201 }, handle.db)).toThrow(
				"integer_out_of_range",
			)
			expect(() => sessionMessagePage({ sessionId: "x".repeat(257) }, handle.db)).toThrow("session_id_too_long")
		} finally {
			handle.db.close()
		}
	})

	it("does not expose internal scheduled-chat transcripts", () => {
		const handle = createSessionsDb(":memory:")
		try {
			handle.stmts.insertSession.run("scheduled", "Scheduled", 1, 1, null)
			handle.stmts.updateSessionMeta.run(
				JSON.stringify(autonomySessionMetadata("generic", "user-1")),
				1,
				"scheduled",
			)
			handle.stmts.insertMessage.run("scheduled", "user", "hidden", 1)

			expect(() => sessionMessagePage({ sessionId: "scheduled" }, handle.db)).toThrow("session_not_found")
		} finally {
			handle.db.close()
		}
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
			userPreferences: { contextSize: 32768, workspace: "/workspace" },
			device: {
				llmBaseUrl: "http://router/v1",
				llmApiKeyConfigured: true,
				defaultModel: "clara",
			},
		})
	})
})
