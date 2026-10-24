import { fsyncSync, readFileSync, writeFileSync } from "node:fs"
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
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>()
	return { ...actual, fsyncSync: vi.fn(actual.fsyncSync) }
})

describe("device settings durability and reconciliation", () => {
	it.each([
		{ llmApiKey: null, mcpServers: "invalid" },
		{ mcpServers: [{ command: "unused" }] },
		{ memoryStore: { mem0: { embeddingApiKey: null } } },
	])("retains recovered credentials and servers when editing after malformed fields: %j", async (invalid) => {
		const { POST } = await import("../../../server/routes/api/settings/device/route")
		saveDeviceSettings({
			llmBaseUrl: "http://test.invalid/v1",
			llmApiKey: "retained-key",
			defaultModel: "previous",
			mcpServers: [{ name: "retained", command: "unused" }],
			memoryStore: { mem0: { embeddingApiKey: "retained-memory-key" } },
		})
		const path = deviceSettingsPath()
		const original = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
		writeFileSync(path, JSON.stringify({ ...original, ...invalid }))
		const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
		try {
			const response = await POST({
				request: new Request("http://test/api/settings/device", {
					method: "POST",
					body: JSON.stringify({ ...loadDeviceSettings(), defaultModel: "edited" }),
				}),
			} as Parameters<typeof POST>[0])
			expect(response.status).toBe(200)
			expect(loadDeviceSettings()).toMatchObject({
				llmApiKey: "retained-key",
				defaultModel: "edited",
				mcpServers: [{ name: "retained", command: "unused" }],
				memoryStore: { mem0: { embeddingApiKey: "retained-memory-key" } },
			})
			expect(JSON.parse(readFileSync(`${path}.bak`, "utf8"))).toEqual(original)
		} finally {
			warning.mockRestore()
		}
	})

	it.each([2, 3, 4])("reconciles only published settings after a failure at flush %i", async (failedFlush) => {
		const { POST } = await import("../../../server/routes/api/settings/device/route")
		const { configureVoiceListener } = await import("../audio/voice-listener")
		const { reconcileMcpPool } = await import("../integrations/mcp-pool")
		const actual = await vi.importActual<typeof import("node:fs")>("node:fs")
		saveDeviceSettings({
			llmBaseUrl: "http://test.invalid/v1",
			llmApiKey: "test-key",
			defaultModel: "previous",
			mcpServers: [],
		})
		await Promise.resolve()
		vi.mocked(configureVoiceListener).mockClear()
		vi.mocked(reconcileMcpPool).mockClear()

		let flushes = 0
		vi.mocked(fsyncSync).mockImplementation((fd) => {
			if (++flushes === failedFlush) throw new Error("Simulated flush failure")
			actual.fsyncSync(fd)
		})
		try {
			const attempt = POST({
				request: new Request("http://test/api/settings/device", {
					method: "POST",
					body: JSON.stringify({ ...loadDeviceSettings(), defaultModel: "published" }),
				}),
			} as Parameters<typeof POST>[0])
			await expect(attempt).rejects.toThrow(
				failedFlush === 4 ? "Settings were applied" : "Simulated flush failure",
			)
			if (failedFlush === 4)
				await expect(attempt).rejects.toMatchObject({
					status: 500,
					body: {
						message: "Settings were applied, but saving did not finish. Please retry saving.",
					},
				})
			const published = failedFlush === 4
			expect(loadDeviceSettings().defaultModel).toBe(published ? "published" : "previous")
			expect(JSON.parse(readFileSync(`${deviceSettingsPath()}.bak`, "utf8"))).toMatchObject({
				defaultModel: "previous",
			})
			expect(vi.mocked(configureVoiceListener).mock.calls).toHaveLength(published ? 1 : 0)
			expect(vi.mocked(reconcileMcpPool).mock.calls).toHaveLength(published ? 1 : 0)
		} finally {
			vi.mocked(fsyncSync).mockImplementation(actual.fsyncSync)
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
})
