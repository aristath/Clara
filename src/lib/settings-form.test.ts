import { describe, expect, it } from "vitest"
import type { Settings } from "$lib/types/settings"
import {
	deviceSettingsFromSettings,
	defaultToolIntentGuard,
	memoryContextFromForm,
	memoryContextFromSettings,
	memoryStoreFormFromSettings,
	memoryStoreFromForm,
	memoryStoreFromSettings,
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
			memoryStore: { mem0: { userId: "user-1" } },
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

describe("memoryStoreFromSettings", () => {
	it("normalizes missing Mem0 settings into the UI defaults", () => {
		expect(memoryStoreFromSettings(baseSettings)).toEqual({
			mem0: {
				userId: "user-1",
				collectionName: "clara_memories",
				vectorStoreProvider: "pgvector",
				vectorStoreConfig: {},
				embeddingModel: "ibm-granite/granite-embedding-311m-multilingual-r2",
				embeddingBaseUrl: "",
				embeddingApiKey: "",
				embeddingDims: 768,
				disableHistory: true,
				infer: false,
				duplicateThreshold: 0.96,
			},
		})
	})

	it("converts normalized settings into editable text fields", () => {
		const form = memoryStoreFormFromSettings({
			...baseSettings,
			memoryStore: {
				mem0: {
					vectorStoreConfig: { region: "local" },
					embeddingDims: 768,
				},
			},
		})
		expect(form.vectorStoreConfigText).toBe(JSON.stringify({ region: "local" }, null, 2))
		expect(form.embeddingDimsText).toBe("768")
	})
})

describe("memoryStoreFromForm", () => {
	it("builds a Mem0 store payload from editable form fields", () => {
		expect(
			memoryStoreFromForm({
				userId: " user-1 ",
				collectionName: " memories ",
				vectorStoreConfigText: '{"path":"local"}',
				embeddingModel: " granite ",
				embeddingBaseUrl: " http://localhost:11434/v1 ",
				embeddingApiKey: "local-key",
				embeddingDimsText: "1536.9",
				duplicateThreshold: 1.4,
			}),
		).toEqual({
			mem0: {
				userId: "user-1",
				collectionName: "memories",
				vectorStoreProvider: "pgvector",
				vectorStoreConfig: { path: "local" },
				embeddingModel: "granite",
				embeddingBaseUrl: "http://localhost:11434/v1",
				embeddingApiKey: "local-key",
				embeddingDims: 1536,
				disableHistory: true,
				infer: false,
				duplicateThreshold: 1,
			},
		})
	})

	it("omits invalid embedding dimensions", () => {
		const result = memoryStoreFromForm({
			userId: "",
			collectionName: "",
			vectorStoreConfigText: "",
			embeddingModel: "",
			embeddingBaseUrl: "",
			embeddingApiKey: "",
			embeddingDimsText: "-3",
			duplicateThreshold: 0.4,
		})
		expect(result.mem0?.embeddingDims).toBeUndefined()
	})

	it("preserves an explicit duplicate threshold of zero", () => {
		const result = memoryStoreFromForm({
			userId: "",
			collectionName: "",
			vectorStoreConfigText: "",
			embeddingModel: "",
			embeddingBaseUrl: "",
			embeddingApiKey: "",
			embeddingDimsText: "",
			duplicateThreshold: 0,
		})
		expect(result.mem0?.duplicateThreshold).toBe(0)
	})

	it("ignores invalid vector-store JSON unless strict mode is requested", () => {
		expect(
			memoryStoreFromForm({
				userId: "",
				collectionName: "",
				vectorStoreConfigText: "[1,2,3]",
				embeddingModel: "",
				embeddingBaseUrl: "",
				embeddingApiKey: "",
				embeddingDimsText: "",
				duplicateThreshold: 0.96,
			}).mem0?.vectorStoreConfig,
		).toEqual({})
	})

	it("throws invalid vector-store JSON in strict mode", () => {
		expect(() =>
			memoryStoreFromForm(
				{
					userId: "",
					collectionName: "",
					vectorStoreConfigText: "[1,2,3]",
					embeddingModel: "",
					embeddingBaseUrl: "",
					embeddingApiKey: "",
					embeddingDimsText: "",
					duplicateThreshold: 0.96,
				},
				true,
			),
		).toThrow("Mem0 vector store config must be a JSON object")
	})
})
