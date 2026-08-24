import { afterEach, describe, expect, it } from "vitest"
import type { Settings } from "$lib/types/settings"
import { emitActivity, resetActivityForTests } from "$lib/server/observability/activity"
import { dispatchPipeRpc, mobileSettingsSnapshot } from "./rpc"

afterEach(() => resetActivityForTests())

describe("pipe read RPC", () => {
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
