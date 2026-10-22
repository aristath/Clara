import { fsyncSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { describe, expect, it, vi } from "vitest"
import { CLARA_DIR } from "./paths"
import { join } from "node:path"
import { deviceSettingsPath } from "./device-settings"
import { loadDeviceSettings, saveDeviceSettings, saveUserPreferences, loadSettings } from "./settings"
import { userSettingsPath, runWithUserContext } from "./users"
import { subscribeSyncAvailable, type SyncAvailableSignal } from "../sync/change-signal"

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

describe("device settings routes and phone synchronization", () => {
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
		const signals: SyncAvailableSignal[] = []
		const unsubscribe = subscribeSyncAvailable((signal) => signals.push(signal))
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
			expect(signals).toHaveLength(published ? 1 : 0)
		} finally {
			vi.mocked(fsyncSync).mockImplementation(actual.fsyncSync)
			unsubscribe()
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

	it("shares file edits with phones, keeps secrets redacted, preserves user preferences and SQLite, and rejects failed saves", async () => {
		const { dispatchPipeWrite } = await import("../edge/bridge")
		const { computeUserSync } = await import("../sync/changelog")
		const { POST } = await import("../../../server/routes/api/settings/device/route")
		const { configureVoiceListener } = await import("../audio/voice-listener")
		const backupPath = join(CLARA_DIR, "app.sqlite")
		const backup = "Retained SQLite backup bytes"
		writeFileSync(backupPath, backup)
		saveDeviceSettings({
			defaultModel: "file-model",
			llmApiKey: "private-key",
			llmBaseUrl: "http://127.0.0.1:1/v1",
			mcpServers: [],
		})
		saveDeviceSettings({ ...loadDeviceSettings(), contextSize: 1234 })
		await saveUserPreferences({ workspace: "/tmp/user-workspace" })
		const preferences = readFileSync(userSettingsPath())
		const baseline = await computeUserSync({})
		const version = (baseline.entities.settings as { version: string }).version
		const signals: SyncAvailableSignal[] = []
		const unsubscribe = subscribeSyncAvailable((signal) => signals.push(signal))
		try {
			const result = await dispatchPipeWrite(
				"user-1",
				"settings.update",
				{
					scope: "device",
					patch: { defaultModel: "phone-model", speechVolume: 0, soulUpdate: { enabled: false } },
				},
				"file-settings-phone-edit-001",
			)
			expect(result.ok).toBe(true)
			const updated = await computeUserSync({ settings: version })
			const delta = updated.entities.settings as { version: string; snapshot: Record<string, unknown>[] }
			expect(delta.version).not.toBe(version)
			expect(delta.snapshot[0]).toMatchObject({
				defaultModel: "phone-model",
				soulUpdate: { enabled: false },
				contextSize: 1234,
				userPreferences: { workspace: "/tmp/user-workspace" },
			})
			expect(JSON.stringify(delta)).not.toContain("private-key")
			expect(JSON.stringify(delta)).not.toContain("llmApiKey")
			expect(signals.some((signal) => signal.userId === null && signal.entities.includes("settings"))).toBe(true)
			expect(loadDeviceSettings()).toMatchObject({
				defaultModel: "phone-model",
				speechVolume: 0,
				llmApiKey: "private-key",
			})
			expect(readFileSync(userSettingsPath())).toEqual(preferences)
			expect(readFileSync(backupPath, "utf8")).toBe(backup)
			const path = deviceSettingsPath()
			const original = readFileSync(path)
			renameSync(path, `${path}.retained`)
			mkdirSync(path)
			vi.mocked(configureVoiceListener).mockClear()
			signals.length = 0
			try {
				const body = { ...loadDeviceSettings(), defaultModel: "must-not-save" }
				await expect(
					POST({
						request: new Request("http://test/api/settings/device", {
							method: "POST",
							body: JSON.stringify(body),
						}),
					} as Parameters<typeof POST>[0]),
				).rejects.toThrow("regular files")
				const failed = await dispatchPipeWrite(
					"user-1",
					"settings.update",
					{ scope: "device", patch: { defaultModel: "must-not-save" } },
					"file-settings-phone-failure-001",
				)
				expect(failed.ok).toBe(false)
				expect(configureVoiceListener).not.toHaveBeenCalled()
				expect(signals).toEqual([])
				expect(readFileSync(`${path}.retained`)).toEqual(original)
			} finally {
				rmSync(path, { recursive: true })
				renameSync(`${path}.retained`, path)
			}
		} finally {
			unsubscribe()
		}
	})
})
