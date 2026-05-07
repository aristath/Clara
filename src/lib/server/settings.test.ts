import { mkdtempSync, rmSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest"
import type { Settings } from "$lib/types/settings"

const mockState = vi.hoisted(() => ({
	appSettings: new Map<string, unknown>(),
	root: "",
	sharedDir: "",
	userDir: "",
	userSettingsPath: "",
}))

vi.mock("./app-db", () => ({
	getAppHandle: () => ({
		getAppSetting: (key: string) => mockState.appSettings.get(key) ?? null,
		setAppSetting: (key: string, value: unknown) => {
			mockState.appSettings.set(key, value)
		},
	}),
}))

vi.mock("./user-context.ts", () => ({
	get SHARED_DIR() { return mockState.sharedDir },
	userDataDir: () => mockState.userDir,
	userSettingsPath: () => mockState.userSettingsPath,
}))

describe("settings ownership", () => {
	beforeEach(async () => {
		mockState.appSettings.clear()
		mockState.root = mkdtempSync(join(tmpdir(), "assistant-settings-"))
		mockState.sharedDir = join(mockState.root, "shared")
		mockState.userDir = join(mockState.root, "users", "user-1")
		mockState.userSettingsPath = join(mockState.userDir, "settings.json")
		await mkdir(mockState.sharedDir, { recursive: true })
		await mkdir(mockState.userDir, { recursive: true })
		vi.resetModules()
	})

	afterEach(() => {
		rmSync(mockState.root, { recursive: true, force: true })
	})

	it("migrates legacy mixed settings into device storage while loading user preferences from the user file", async () => {
		await writeFile(mockState.userSettingsPath, JSON.stringify({
			llmBaseUrl: "http://device.example/v1",
			llmApiKey: "device-key",
			defaultModel: "device-model",
			mcpServers: [{ name: "wiki", command: "node" }],
			contextSize: 8192,
			workspace: "~/workspace",
			memoryContext: { enabled: true, limit: 7 },
		}), "utf8")

		const { loadSettings } = await import("./settings")
		const settings = await loadSettings()

		expect(settings).toMatchObject({
			llmBaseUrl: "http://device.example/v1",
			llmApiKey: "device-key",
			defaultModel: "device-model",
			contextSize: 8192,
			workspace: "~/workspace",
			memoryContext: { enabled: true, limit: 7 },
		})
		expect(mockState.appSettings.get("device_settings")).toMatchObject({
			llmBaseUrl: "http://device.example/v1",
			llmApiKey: "device-key",
			defaultModel: "device-model",
			mcpServers: [{ name: "wiki", command: "node" }],
		})
		expect(mockState.appSettings.get("device_settings")).not.toHaveProperty("workspace")
		expect(mockState.appSettings.get("device_settings")).not.toHaveProperty("memoryContext")
	})

	it("saves device settings and user preferences to their separate sources of truth", async () => {
		const { saveSettings } = await import("./settings")
		const input: Settings = {
			llmBaseUrl: "http://device.example/v1",
			llmApiKey: "device-key",
			defaultModel: "device-model",
			mcpServers: [{ name: "wiki", command: "node" }],
			postRunHook: { taskId: "retrospective" },
			memoryStore: { mem0: { collectionName: "assistant_memories" } },
			contextSize: 4096,
			workspace: "~/workspace",
			memoryContext: { enabled: false, limit: 3 },
		}

		await saveSettings(input)

		expect(mockState.appSettings.get("device_settings")).toMatchObject({
			llmBaseUrl: "http://device.example/v1",
			llmApiKey: "device-key",
			defaultModel: "device-model",
			mcpServers: [{ name: "wiki", command: "node" }],
			postRunHook: { taskId: "retrospective" },
			memoryStore: { mem0: { collectionName: "assistant_memories" } },
		})
		expect(mockState.appSettings.get("device_settings")).not.toHaveProperty("contextSize")
		expect(mockState.appSettings.get("device_settings")).not.toHaveProperty("workspace")

		const userPreferences = JSON.parse(await readFile(mockState.userSettingsPath, "utf8"))
		expect(userPreferences).toEqual({
			contextSize: 4096,
			workspace: "~/workspace",
			memoryContext: { enabled: false, limit: 3 },
		})
	})

	it("migrates stored post-run hook settings from pipelineId to taskId", async () => {
		mockState.appSettings.set("device_settings", {
			llmBaseUrl: "http://device.example/v1",
			llmApiKey: "device-key",
			defaultModel: "device-model",
			mcpServers: [],
			postRunHook: { pipelineId: "post-run-retrospective" },
		})

		const { loadDeviceSettings } = await import("./settings")
		const settings = await loadDeviceSettings()

		expect(settings.postRunHook).toEqual({ taskId: "post-run-retrospective" })
		expect(mockState.appSettings.get("device_settings")).toMatchObject({
			postRunHook: { taskId: "post-run-retrospective" },
		})
	})

	it("removes stale memory backend selectors from stored device settings", async () => {
		mockState.appSettings.set("device_settings", {
			llmBaseUrl: "http://device.example/v1",
			llmApiKey: "device-key",
			defaultModel: "device-model",
			mcpServers: [],
			memoryStore: {
				backend: "mem0",
				mem0: { collectionName: "assistant_memories" },
			},
		})

		const { loadDeviceSettings } = await import("./settings")
		const settings = await loadDeviceSettings()

		expect(settings.memoryStore).toEqual({
			mem0: { collectionName: "assistant_memories" },
		})
		expect(mockState.appSettings.get("device_settings")).toMatchObject({
			memoryStore: { mem0: { collectionName: "assistant_memories" } },
		})
		expect(
			(mockState.appSettings.get("device_settings") as { memoryStore?: Record<string, unknown> }).memoryStore,
		).not.toHaveProperty("backend")
	})
})
