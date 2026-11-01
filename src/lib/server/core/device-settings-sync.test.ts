import { settingsFault } from "./settings-query.test-support.ts"
import { readFileSync, writeFileSync } from "node:fs"
import { describe, expect, it, vi } from "vitest"
import { deviceSettingsPath } from "./device-settings"
import { loadDeviceSettings, saveDeviceSettings, saveUserPreferences, loadSettings } from "./settings"
import { userSettingsPath, runWithUserContext } from "./users"

vi.mock("../audio/voice-listener", () => ({ configureVoiceListener: vi.fn() }))
vi.mock("../observability/activity", () => ({ configureActivityHeartbeat: vi.fn() }))
vi.mock("../autonomy/service", () => ({ reloadAutonomyTimers: vi.fn() }))
vi.mock("../integrations/mcp-pool", () => ({ reconcileMcpPool: vi.fn() }))
vi.mock("../integrations/breathing", () => ({ configureDefaultBreathing: vi.fn().mockResolvedValue(undefined) }))
vi.mock("../integrations/audio-output", () => ({ applySpeechVolume: vi.fn().mockResolvedValue(undefined) }))
describe("device settings durability and reconciliation", () => {
	it.each([
		{ llmApiKey: null, mcpServers: "invalid" },
		{ mcpServers: [{ command: "unused" }] },
		{ memoryStore: { embeddingApiKey: null } },
	])("rejects malformed settings without replacing credentials or servers: %j", (invalid) => {
		saveDeviceSettings({
			llmBaseUrl: "http://test.invalid/v1",
			llmApiKey: "retained-key",
			defaultModel: "previous",
			mcpServers: [{ name: "retained", command: "unused" }],
			memoryStore: { embeddingApiKey: "retained-memory-key" },
		})
		const path = deviceSettingsPath()
		const original = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
		writeFileSync(path, JSON.stringify({ ...original, ...invalid }))
		const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
		try {
			expect(() => loadDeviceSettings()).toThrow("Invalid device settings field")
			expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ ...original, ...invalid })
		} finally {
			writeFileSync(path, JSON.stringify(original))
			warning.mockRestore()
		}
	})

	it.each([1, 2])("reconciles only published settings after a failure at flush %i", async (failedFlush) => {
		const { POST } = await import("../../../server/routes/api/settings/device/route")
		const { configureVoiceListener } = await import("../audio/voice-listener")
		const { reconcileMcpPool } = await import("../integrations/mcp-pool")
		saveDeviceSettings({
			llmBaseUrl: "http://test.invalid/v1",
			llmApiKey: "test-key",
			defaultModel: "previous",
			mcpServers: [],
		})
		await Promise.resolve()
		vi.mocked(configureVoiceListener).mockClear()
		vi.mocked(reconcileMcpPool).mockClear()

		settingsFault.mode = failedFlush === 2 ? "directory-flush" : "file-flush"
		try {
			const attempt = POST({
				request: new Request("http://test/api/settings/device", {
					method: "POST",
					body: JSON.stringify({ ...loadDeviceSettings(), defaultModel: "published" }),
				}),
			} as Parameters<typeof POST>[0])
			await expect(attempt).rejects.toThrow(
				failedFlush === 2 ? "Settings were applied" : "Simulated flush failure",
			)
			if (failedFlush === 2)
				await expect(attempt).rejects.toMatchObject({
					status: 500,
					body: {
						message: "Settings were applied, but saving did not finish. Please retry saving.",
					},
				})
			const published = failedFlush === 2
			expect(loadDeviceSettings().defaultModel).toBe(published ? "published" : "previous")

			expect(vi.mocked(configureVoiceListener).mock.calls).toHaveLength(published ? 1 : 0)
			expect(vi.mocked(reconcileMcpPool).mock.calls).toHaveLength(published ? 1 : 0)
		} finally {
			settingsFault.mode = ""
		}
		const retry = await POST({
			request: new Request("http://test/api/settings/device", {
				method: "POST",
				body: JSON.stringify({ ...loadDeviceSettings(), defaultModel: "retried" }),
			}),
		} as Parameters<typeof POST>[0])
		expect(retry.status).toBe(200)
		expect(loadDeviceSettings().defaultModel).toBe("retried")
	})

	it("shares recall and context policy across accounts while preserving workspace ownership", async () => {
		const memoryContext = {
			enabled: true,
			user: { limit: 3, minScore: 0.5 },
			assistant: { limit: 1, minScore: 0.8 },
			timeoutMs: 10000,
		}
		saveDeviceSettings({ ...loadDeviceSettings(), contextSize: 250000, memoryContext })
		for (const user of ["user-1", "clara"]) {
			await runWithUserContext(user, async () => {
				await saveUserPreferences({ workspace: `/workspace/${user}` })
				expect(await loadSettings()).toMatchObject({
					contextSize: 250000,
					memoryContext,
					workspace: `/workspace/${user}`,
				})
				const persisted = JSON.parse(readFileSync(userSettingsPath(), "utf8")) as Record<string, unknown>
				expect(persisted).not.toHaveProperty("contextSize")
				expect(persisted).not.toHaveProperty("memoryContext")
			})
		}
	})
	it("keeps concurrent asynchronous saves in their request-local profile", async () => {
		await Promise.all(
			["user-1", "clara"].map((user) =>
				runWithUserContext(user, async () => {
					await Promise.all([
						saveUserPreferences({ workspace: `/one/${user}` }),
						saveUserPreferences({ workspace: `/two/${user}` }),
					])
					expect(await loadSettings()).toMatchObject({ workspace: `/two/${user}` })
				}),
			),
		)
	})
})
