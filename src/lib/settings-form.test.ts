import defaults from "../../packages/settings/defaults.json" with { type: "json" }
import { describe, expect, it } from "vitest"
import type { Settings } from "$lib/types/settings"
import {
	deviceSettingsFromSettings,
	memoryContextFromForm,
	memoryContextFromSettings,
} from "../../apps/clara-ui/src/browser/index.js"

const baseSettings: Settings = {
	llmBaseUrl: "",
	llmApiKey: "",
	defaultModel: "",
	contextSize: 0,
	workspace: "",
	mcpServers: [],
}

describe("deviceSettingsFromSettings", () => {
	it("keeps device settings when overriding the default model", () => {
		const settings: Settings = {
			...baseSettings,
			defaultModel: "old-model",
			urlSummarizerBaseUrl: "http://summarizer.local",
			activityHeartbeatMs: 2500,
			toolIntentGuard: structuredClone(defaults.toolIntentGuard),
			toolPermissions: {
				profiles: {
					chat: {
						default: "deny",
						tools: { web_url_read: "deny" },
					},
				},
			},
			autonomy: {
				generic: { enabled: false, intervalMs: 1000, minIdleMs: 2000 },
				user: { enabled: true, intervalMs: 3000, minIdleMs: 4000 },
			},
			soulUpdate: { enabled: false },
			subconsciousEnabled: false,
			contextSize: 8192,
			workspace: "/tmp/clara-workspace",
			memoryContext: { enabled: false },
		}

		expect(deviceSettingsFromSettings(settings, { defaultModel: "new-model" })).toEqual({
			llmBaseUrl: "",
			llmApiKey: "",
			defaultModel: "new-model",
			contextSize: 8192,
			memoryContext: settings.memoryContext,
			urlSummarizerBaseUrl: "http://summarizer.local",
			activityHeartbeatMs: 2500,
			mcpServers: [],
			toolPermissions: settings.toolPermissions,
			toolIntentGuard: settings.toolIntentGuard,
			autonomy: settings.autonomy,
			soulUpdate: { enabled: false },
			subconsciousEnabled: false,
		})
	})
})

describe("memory context invocation settings", () => {
	it("defaults to enabled", () => {
		expect(memoryContextFromSettings(baseSettings)).toEqual({ enabled: true })
	})
	it("preserves the invocation switch without adding retrieval policy", () => {
		expect(memoryContextFromForm({ enabled: false })).toEqual({ enabled: false })
		expect(memoryContextFromSettings({ ...baseSettings, memoryContext: { enabled: false } })).toEqual({
			enabled: false,
		})
	})
})
