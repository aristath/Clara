import { describe, expect, it } from "vitest"
import type { Settings } from "$lib/types/settings"
import {
	deviceSettingsFromSettings,
	memoryContextFromForm,
	memoryContextFromSettings,
	memoryStoreFormFromSettings,
	memoryStoreFromForm,
	memoryStoreFromSettings,
	workingMemoryContextFromForm,
	workingMemoryContextFromSettings,
} from "./settings-form"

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
			toolPermissions: {
				profiles: {
					chat: {
						default: "deny",
						tools: { web_url_read: "deny" },
					},
				},
			},
			toolIntentGuard: {
				enabled: false,
				preTurnPhrases: ["pause"],
				postTurnPhrases: ["done"],
			},
			autonomy: {
				generic: { enabled: false, intervalMs: 1000, minIdleMs: 2000 },
				user: { enabled: true, intervalMs: 3000, minIdleMs: 4000 },
			},
			postRunHook: { taskId: "after-run" },
			workingMemoryContext: { pastDays: 2, futureDays: 3 },
			memoryStore: { mem0: { userId: "user-1" } },
			contextSize: 8192,
			workspace: "/tmp/clara-workspace",
			memoryContext: { enabled: false, limit: 3 },
		}

		expect(deviceSettingsFromSettings(settings, { defaultModel: "new-model" })).toEqual({
			llmBaseUrl: "",
			llmApiKey: "",
			defaultModel: "new-model",
			urlSummarizerBaseUrl: "http://summarizer.local",
			activityHeartbeatMs: 2500,
			mcpServers: [],
			toolPermissions: settings.toolPermissions,
			toolIntentGuard: settings.toolIntentGuard,
			autonomy: settings.autonomy,
			postRunHook: settings.postRunHook,
			workingMemoryContext: settings.workingMemoryContext,
			memoryStore: settings.memoryStore,
		})
	})
})

describe("memoryContextFromSettings", () => {
	it("fills missing memory-context settings with app defaults", () => {
		expect(memoryContextFromSettings(baseSettings)).toEqual({
			enabled: true,
			limit: 5,
			minScore: 0.35,
			maxChars: 1600,
			timeoutMs: 1800,
		})
	})

	it("preserves explicit disabled and numeric values", () => {
		expect(memoryContextFromSettings({
			...baseSettings,
			memoryContext: {
				enabled: false,
				limit: 9,
				minScore: 0.6,
				maxChars: 2400,
				timeoutMs: 700,
			},
		})).toEqual({
			enabled: false,
			limit: 9,
			minScore: 0.6,
			maxChars: 2400,
			timeoutMs: 700,
		})
	})
})

describe("memoryContextFromForm", () => {
	it("clamps invalid low integer fields without mutating boolean or score", () => {
		expect(memoryContextFromForm({
			enabled: false,
			limit: -2,
			minScore: -4,
			maxChars: 99,
			timeoutMs: 50,
		})).toEqual({
			enabled: false,
			limit: 1,
			minScore: -4,
			maxChars: 200,
			timeoutMs: 100,
		})
	})
})

describe("workingMemoryContextFromSettings", () => {
	it("fills missing working-memory context settings with app defaults", () => {
		expect(workingMemoryContextFromSettings(baseSettings)).toEqual({
			pastDays: 7,
			futureDays: 7,
		})
	})

	it("preserves explicit working-memory context window values", () => {
		expect(workingMemoryContextFromSettings({
			...baseSettings,
			workingMemoryContext: { pastDays: 3, futureDays: 8 },
		})).toEqual({
			pastDays: 3,
			futureDays: 8,
		})
	})

	it("normalizes invalid stored working-memory context values", () => {
		expect(workingMemoryContextFromSettings({
			...baseSettings,
			workingMemoryContext: { pastDays: Number.NaN, futureDays: -4 },
		})).toEqual({
			pastDays: 7,
			futureDays: 0,
		})
	})
})

describe("workingMemoryContextFromForm", () => {
	it("clamps negative window values to zero", () => {
		expect(workingMemoryContextFromForm({ pastDays: -2, futureDays: -1 })).toEqual({
			pastDays: 0,
			futureDays: 0,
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
		expect(memoryStoreFromForm({
			userId: " user-1 ",
			collectionName: " memories ",
			vectorStoreConfigText: '{"path":"local"}',
			embeddingModel: " granite ",
			embeddingBaseUrl: " http://localhost:11434/v1 ",
			embeddingApiKey: "local-key",
			embeddingDimsText: "1536.9",
			duplicateThreshold: 1.4,
		})).toEqual({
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
		expect(memoryStoreFromForm({
			userId: "",
			collectionName: "",
			vectorStoreConfigText: "[1,2,3]",
			embeddingModel: "",
			embeddingBaseUrl: "",
			embeddingApiKey: "",
			embeddingDimsText: "",
			duplicateThreshold: 0.96,
		}).mem0?.vectorStoreConfig).toEqual({})
	})

	it("throws invalid vector-store JSON in strict mode", () => {
		expect(() => memoryStoreFromForm({
			userId: "",
			collectionName: "",
			vectorStoreConfigText: "[1,2,3]",
			embeddingModel: "",
			embeddingBaseUrl: "",
			embeddingApiKey: "",
			embeddingDimsText: "",
			duplicateThreshold: 0.96,
		}, true)).toThrow("Mem0 vector store config must be a JSON object")
	})
})
