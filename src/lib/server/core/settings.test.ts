import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest"
import type { DeviceSettings, UserPreferences } from "$lib/types/settings"

const mockState = vi.hoisted(() => ({
	root: "",
	sharedDir: "",
	userDir: "",
	userSettingsPath: "",
}))

vi.mock("./app-store", () => ({
	getAppHandle: () => {
		throw new Error("Device settings must not open SQLite")
	},
}))

function seedDeviceSettings(value: unknown) {
	writeFileSync(join(mockState.sharedDir, "settings.json"), JSON.stringify(value))
}
function persistedDeviceSettings() {
	return JSON.parse(readFileSync(join(mockState.sharedDir, "settings.json"), "utf8")) as Record<string, unknown>
}

vi.mock("./paths.ts", () => ({
	get CLARA_DIR() {
		return mockState.root
	},
	get SHARED_DIR() {
		return mockState.sharedDir
	},
	get GLOBAL_PLAYBOOK_USER_ID() {
		return "clara"
	},
	get PLAYBOOKS_DIR() {
		return join(mockState.root, "playbooks")
	},
}))

vi.mock("./users.ts", () => ({
	currentUserId: () => "user-1",
	userDataDir: () => mockState.userDir,
	userSettingsPath: () => mockState.userSettingsPath,
}))

describe("settings ownership", () => {
	it("persists the subconscious master switch and retains it for older settings clients", async () => {
		const { loadDeviceSettings, saveDeviceSettings } = await import("./settings")
		expect(loadDeviceSettings().subconsciousEnabled).toBe(true)
		saveDeviceSettings({ ...loadDeviceSettings(), subconsciousEnabled: false })
		expect(persistedDeviceSettings().subconsciousEnabled).toBe(false)
		const { subconsciousEnabled: _enabled, ...older } = loadDeviceSettings()
		saveDeviceSettings(older)
		expect(loadDeviceSettings().subconsciousEnabled).toBe(false)
	})

	it("persists custom guard wording and retains it when older clients omit the guard", async () => {
		const { loadDeviceSettings, saveDeviceSettings } = await import("./settings")
		const current = loadDeviceSettings()
		const guard = {
			...current.toolIntentGuard!,
			preTurnNotice: "Use inline elements or tools for {{matches}}",
			postTurnNotice: "Perform the action.",
		}
		saveDeviceSettings({ ...current, toolIntentGuard: guard })
		expect(loadDeviceSettings().toolIntentGuard).toEqual(guard)
		const { toolIntentGuard: _guard, ...older } = current
		saveDeviceSettings(older)
		expect(loadDeviceSettings().toolIntentGuard).toEqual(guard)
		expect(persistedDeviceSettings().toolIntentGuard).toEqual(guard)
	})
	it("persists the presence context count and preserves it when an older client omits the field", async () => {
		const { loadDeviceSettings, loadSettings, saveDeviceSettings } = await import("./settings")
		const current = loadDeviceSettings()
		expect(current.presenceContextMessages).toBe(5)
		saveDeviceSettings({ ...current, presenceContextMessages: 0 })
		expect((await loadSettings()).presenceContextMessages).toBe(0)
		expect(persistedDeviceSettings().presenceContextMessages).toBe(0)
		const { presenceContextMessages: _count, ...olderClient } = current
		saveDeviceSettings(olderClient)
		expect(loadDeviceSettings().presenceContextMessages).toBe(0)
	})
	it("persists compaction settings across reloads and preserves them when an older client omits them", async () => {
		const { loadDeviceSettings, loadSettings, saveDeviceSettings } = await import("./settings")
		const current = loadDeviceSettings()
		expect(current.chatCompaction).toMatchObject({ recentMessages: 10, model: "subconcious" })
		const chatCompaction = {
			recentMessages: 5,
			model: "gemma4-26b-a4b-iq2m-cpu-32k",
			prompt: "Summarize the gist.",
		}
		saveDeviceSettings({ ...current, chatCompaction })
		expect((await loadSettings()).chatCompaction).toEqual(chatCompaction)
		expect(persistedDeviceSettings().chatCompaction).toEqual(chatCompaction)
		const { chatCompaction: _chatCompaction, ...olderClient } = current
		saveDeviceSettings(olderClient)
		expect(loadDeviceSettings().chatCompaction).toEqual(chatCompaction)
	})
	it("persists flat Markdown configuration and retains it when an older client omits memory settings", async () => {
		const { loadDeviceSettings, loadSettings, saveDeviceSettings } = await import("./settings")
		const current = loadDeviceSettings()
		const memoryStore = {
			userId: "user-1",
			collectionName: "personal",
			embeddingModel: "BAAI/bge-m3",
			embeddingDims: 768,
			duplicateThreshold: 0,
		}
		saveDeviceSettings({ ...current, memoryStore })
		expect((await loadSettings()).memoryStore).toEqual(memoryStore)
		expect(persistedDeviceSettings().memoryStore).toEqual(memoryStore)
		const { memoryStore: _memoryStore, ...olderClient } = loadDeviceSettings()
		saveDeviceSettings(olderClient)
		expect(loadDeviceSettings().memoryStore).toEqual(memoryStore)
	})

	it("uses only canonical flat Markdown settings", async () => {
		const { loadDeviceSettings, saveDeviceSettings } = await import("./settings")
		const config = {
			userId: "user-1",
			collectionName: "my-memories",
			embeddingModel: "custom",
			embeddingBaseUrl: "http://embed/v1",
			embeddingApiKey: "test-key",
			embeddingDims: 384,
		}
		seedDeviceSettings({ memoryStore: config })
		expect(loadDeviceSettings().memoryStore).toEqual(config)
		saveDeviceSettings(loadDeviceSettings())
		expect(persistedDeviceSettings().memoryStore).toEqual(config)
	})

	it("does not apply retired memory prompts to new roles and removes them on an explicit settings save", async () => {
		const { loadDeviceSettings, saveDeviceSettings } = await import("./settings")
		seedDeviceSettings({
			llmBaseUrl: "http://unused",
			llmApiKey: "local",
			defaultModel: "test",
			mcpServers: [],
			memoryStore: {
				splittingPrompt: "Old splitting override.",
				consolidationPrompt: "Old pairwise override.",
				revisionPrompt: "New revision instruction.",
				reviewPrompt: "New review instruction.",
				organizationPrompt: "Organize existing memories.",
				organizationTargetWords: 600,
				organizationNeighbors: 10,
			},
		})
		const loaded = loadDeviceSettings()
		expect(loaded.memoryStore).toMatchObject({
			revisionPrompt: "New revision instruction.",
			reviewPrompt: "New review instruction.",
		})
		expect(loaded.memoryStore).not.toHaveProperty("splittingPrompt")
		expect(loaded.memoryStore).not.toHaveProperty("consolidationPrompt")
		expect(loaded.memoryStore).not.toHaveProperty("organizationTargetWords")
		expect(persistedDeviceSettings().memoryStore).toHaveProperty("splittingPrompt")
		saveDeviceSettings(loaded)
		expect(persistedDeviceSettings().memoryStore).not.toHaveProperty("splittingPrompt")
		expect(persistedDeviceSettings().memoryStore).not.toHaveProperty("consolidationPrompt")
		expect(persistedDeviceSettings().memoryStore).not.toHaveProperty("organizationTargetWords")
		expect(loadDeviceSettings().memoryStore?.revisionPrompt).toBe("New revision instruction.")
		expect(loadDeviceSettings().memoryStore).toMatchObject({
			organizationPrompt: "Organize existing memories.",
			organizationNeighbors: 10,
		})
	})

	beforeEach(async () => {
		mockState.root = mkdtempSync(join(tmpdir(), "assistant-settings-"))
		mockState.sharedDir = join(mockState.root, "shared")
		mockState.userDir = join(mockState.root, "users", "user-1")
		mockState.userSettingsPath = join(mockState.userDir, "settings.json")
		await mkdir(mockState.sharedDir, { recursive: true })
		await mkdir(mockState.userDir, { recursive: true })
		vi.resetModules()
	})

	afterEach(() => {
		vi.unstubAllEnvs()
		rmSync(mockState.root, { recursive: true, force: true })
	})

	it("uses defaults only for absent values and retains explicit empty credentials and zero/false settings", async () => {
		const { loadDeviceSettings } = await import("./settings")
		expect(loadDeviceSettings()).toMatchObject({
			llmBaseUrl: "http://localhost:8080/v1",
			llmApiKey: "local",
		})
		seedDeviceSettings({
			llmBaseUrl: "",
			llmApiKey: "",
			defaultModel: "",
			audioAutoPlay: false,
			speechVolume: 0,
			reasoningLevels: [],
			defaultReasoningEffort: "",
		})
		expect(loadDeviceSettings()).toMatchObject({
			llmBaseUrl: "",
			llmApiKey: "",
			defaultModel: "",
			audioAutoPlay: false,
			speechVolume: 0,
			reasoningLevels: [],
			defaultReasoningEffort: "",
		})
	})

	it("defaults to Qwen efforts and preserves configured efforts across older client saves", async () => {
		const { loadDeviceSettings, saveDeviceSettings } = await import("./settings")
		expect(loadDeviceSettings()).toMatchObject({
			reasoningLevels: ["low", "medium", "xhigh"],
			defaultReasoningEffort: "xhigh",
		})
		saveDeviceSettings({
			...loadDeviceSettings(),
			reasoningLevels: ["quick", "deep"],
			defaultReasoningEffort: "deep",
		})
		const legacy = { ...loadDeviceSettings() }
		delete legacy.reasoningLevels
		delete legacy.defaultReasoningEffort
		saveDeviceSettings(legacy)
		expect(loadDeviceSettings()).toMatchObject({
			reasoningLevels: ["quick", "deep"],
			defaultReasoningEffort: "deep",
		})
		saveDeviceSettings({ ...loadDeviceSettings(), reasoningLevels: ["fast"] })
		expect(loadDeviceSettings().defaultReasoningEffort).toBe("fast")
		saveDeviceSettings({ ...loadDeviceSettings(), reasoningLevels: [] })
		expect(loadDeviceSettings()).toMatchObject({ reasoningLevels: [], defaultReasoningEffort: "" })
	})

	it("loads device settings and user preferences from their separate files without SQLite", async () => {
		seedDeviceSettings({
			llmBaseUrl: "http://device.example/v1",
			llmApiKey: "device-key",
			defaultModel: "device-model",
			urlSummarizerBaseUrl: "http://iota.example:8890",
			activityHeartbeatMs: 2200,
			contextSize: 8192,
			memoryContext: { enabled: true, user: { limit: 7 } },
			mcpServers: [{ name: "search", command: "node" }],
			autonomy: {
				generic: { enabled: false, intervalMs: 900000, minIdleMs: 120000 },
				user: { enabled: true, intervalMs: 300000, minIdleMs: 0 },
			},
		})
		await writeFile(
			mockState.userSettingsPath,
			JSON.stringify({
				contextSize: 32768,
				workspace: "~/workspace",
				memoryContext: { enabled: false, user: { limit: 99 } },
			}),
			"utf8",
		)

		const { loadSettings } = await import("./settings")
		const settings = await loadSettings()

		expect(settings).toMatchObject({
			llmBaseUrl: "http://device.example/v1",
			llmApiKey: "device-key",
			defaultModel: "device-model",
			urlSummarizerBaseUrl: "http://iota.example:8890",
			activityHeartbeatMs: 2200,
			autonomy: {
				generic: { enabled: false, intervalMs: 900000, minIdleMs: 120000 },
				user: { enabled: true, intervalMs: 300000, minIdleMs: 0 },
			},
			contextSize: 8192,
			workspace: "~/workspace",
			memoryContext: { enabled: true, user: { limit: 7 } },
		})
		expect(persistedDeviceSettings()).not.toHaveProperty("workspace")
		expect(persistedDeviceSettings()).toHaveProperty("memoryContext.user.limit", 7)
	})

	it("does not import device settings from user preferences", async () => {
		await writeFile(
			mockState.userSettingsPath,
			JSON.stringify({
				llmBaseUrl: "http://old-device.example/v1",
				llmApiKey: "old-device-key",
				defaultModel: "old-device-model",
				mcpServers: [{ name: "old", command: "node" }],
				contextSize: 8192,
				workspace: "~/workspace",
			}),
			"utf8",
		)

		const { loadSettings } = await import("./settings")
		const settings = await loadSettings()

		expect(settings).toMatchObject({
			llmBaseUrl: "http://localhost:8080/v1",
			llmApiKey: "local",
			defaultModel: "",
			urlSummarizerBaseUrl: "http://127.0.0.1:8890",
			activityHeartbeatMs: 1500,
			mcpServers: [],
			contextSize: 0,
			workspace: "~/workspace",
		})
		expect(existsSync(join(mockState.sharedDir, "settings.json"))).toBe(false)
	})

	it("saves device settings and user preferences to their separate sources of truth", async () => {
		const { saveDeviceSettings, saveUserPreferences } = await import("./settings")
		const deviceSettings: DeviceSettings = {
			contextSize: 4096,
			memoryContext: { enabled: false, user: { limit: 3 } },
			llmBaseUrl: "http://device.example/v1",
			llmApiKey: "device-key",
			defaultModel: "device-model",
			urlSummarizerBaseUrl: "http://iota.example:8890",
			activityHeartbeatMs: 1800,
			mcpServers: [{ name: "search", command: "node" }],
			autonomy: {
				generic: { enabled: false, intervalMs: 900000, minIdleMs: 120000 },
				user: { enabled: true, intervalMs: 300000, minIdleMs: 0 },
			},
			memoryStore: { collectionName: "clara_memories" },
		}
		const userPreferences: UserPreferences = {
			workspace: "~/workspace",
		}

		saveDeviceSettings(deviceSettings)
		await saveUserPreferences(userPreferences)

		expect(persistedDeviceSettings()).toMatchObject({
			llmBaseUrl: "http://device.example/v1",
			llmApiKey: "device-key",
			defaultModel: "device-model",
			urlSummarizerBaseUrl: "http://iota.example:8890",
			activityHeartbeatMs: 1800,
			mcpServers: [{ name: "search", command: "node" }],
			autonomy: {
				generic: { enabled: false, intervalMs: 900000, minIdleMs: 120000 },
				user: { enabled: true, intervalMs: 300000, minIdleMs: 0 },
			},
			memoryStore: { collectionName: "clara_memories" },
		})
		expect(persistedDeviceSettings()).toHaveProperty("contextSize", 4096)
		expect(persistedDeviceSettings()).toHaveProperty("memoryContext.user.limit", 3)
		expect(persistedDeviceSettings()).not.toHaveProperty("workspace")

		const savedUserPreferences = JSON.parse(await readFile(mockState.userSettingsPath, "utf8")) as unknown
		expect(savedUserPreferences).toEqual({
			workspace: "~/workspace",
		})
	})

	it("persists soulUpdate device setting through save and load", async () => {
		const { saveDeviceSettings, loadDeviceSettings } = await import("./settings")
		saveDeviceSettings({
			llmBaseUrl: "http://device.example/v1",
			llmApiKey: "device-key",
			defaultModel: "device-model",
			mcpServers: [],
			soulUpdate: { enabled: false },
		})
		expect(loadDeviceSettings().soulUpdate).toEqual({ enabled: false })

		saveDeviceSettings({
			llmBaseUrl: "http://device.example/v1",
			llmApiKey: "device-key",
			defaultModel: "device-model",
			mcpServers: [],
			soulUpdate: { enabled: true },
		})
		expect(loadDeviceSettings().soulUpdate).toEqual({ enabled: true })
	})
	it("persists the audio mix and owned default, preserving them when another client omits the new fields", async () => {
		const { saveDeviceSettings, saveUserPreferences, loadSettings } = await import("./settings")
		const device = { llmBaseUrl: "", llmApiKey: "", defaultModel: "", mcpServers: [] }
		saveDeviceSettings({ ...device, speechVolume: 0, breathingVolume: 0.4 })
		await saveUserPreferences({ workspace: "~/workspace", defaultBreathingPreset: "slow.wav" })
		expect(await loadSettings()).toMatchObject({
			speechVolume: 0,
			breathingVolume: 0.4,
			defaultBreathingPreset: "slow.wav",
		})
		saveDeviceSettings(device)
		await saveUserPreferences({ workspace: "~/workspace" })
		expect(await loadSettings()).toMatchObject({
			speechVolume: 0,
			breathingVolume: 0.4,
			defaultBreathingPreset: "slow.wav",
		})
		await saveUserPreferences({ workspace: "~/workspace", defaultBreathingPreset: "" })
		expect((await loadSettings()).defaultBreathingPreset).toBe("")
	})

	it("normalizes invalid persisted activity heartbeat interval settings", async () => {
		seedDeviceSettings({
			llmBaseUrl: "http://device.example/v1",
			llmApiKey: "device-key",
			defaultModel: "device-model",
			mcpServers: [],
			activityHeartbeatMs: "not-a-number",
		})

		const { loadDeviceSettings } = await import("./settings")
		const settings = loadDeviceSettings()

		expect(settings.activityHeartbeatMs).toBe(1500)
	})

	it("preserves an explicitly configured shared workspace", async () => {
		await writeFile(
			mockState.userSettingsPath,
			JSON.stringify({
				contextSize: 0,
				workspace: "~/.clara",
			}),
			"utf8",
		)

		const { loadSettings } = await import("./settings")
		const settings = await loadSettings()

		expect(settings.workspace).toBe("~/.clara")
	})

	it("does not silently discard malformed user preferences", async () => {
		await writeFile(mockState.userSettingsPath, "{not json", "utf8")

		const { loadSettings } = await import("./settings")

		await expect(loadSettings()).rejects.toThrow()
	})
})
