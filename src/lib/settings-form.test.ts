import { describe, expect, it } from "vitest"
import type { Settings } from "$lib/types/settings"
import {
	deviceSettingsFromSettings,
	defaultToolIntentGuard,
	memoryContextFromForm,
	memoryContextFromSettings,
} from "@clara/shared"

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
			toolIntentGuard: { ...defaultToolIntentGuard(), postTurnNotice: "Use the appropriate action." },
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
			postRunHook: { playbookId: "after-run" },
			memoryStore: { userId: "user-1" },
			contextSize: 8192,
			workspace: "/tmp/clara-workspace",
			memoryContext: { enabled: false, limit: 3 },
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
			postRunHook: settings.postRunHook,
			memoryStore: settings.memoryStore,
		})
	})
})

describe("contextual memory settings", () => {
	it("uses separate defaults, ignoring obsolete leading-recall limits", () => {
		expect(
			memoryContextFromSettings({ ...baseSettings, memoryContext: { limit: 5, maxChars: 2000, minScore: 0.2 } }),
		).toEqual({
			enabled: true,
			user: { limit: 3, minScore: 0.5 },
			assistant: { limit: 1, minScore: 0.8 },
			timeoutMs: 1800,
		})
	})
	it("preserves zero counts, independent thresholds and the master switch", () => {
		const memoryContext = {
			enabled: false,
			user: { limit: 0, minScore: 0.4 },
			assistant: { limit: 2, minScore: 0.9 },
			timeoutMs: 700,
		}
		expect(memoryContextFromSettings({ ...baseSettings, memoryContext })).toEqual(memoryContext)
		expect(memoryContextFromForm(memoryContext)).toEqual(memoryContext)
	})
	it("normalizes invalid fields to the search engine's supported ranges", () => {
		expect(
			memoryContextFromForm({
				enabled: true,
				user: { limit: -2, minScore: -4 },
				assistant: { limit: NaN, minScore: Infinity },
				timeoutMs: 50,
			}),
		).toEqual({
			enabled: true,
			user: { limit: 0, minScore: -1 },
			assistant: { limit: 1, minScore: 0.8 },
			timeoutMs: 100,
		})
	})
})
