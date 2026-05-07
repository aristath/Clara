import { describe, expect, it } from "vitest"
import type { Settings } from "$lib/types/settings"
import {
	memoryContextFromForm,
	memoryContextFromSettings,
	memoryStoreFormFromSettings,
	memoryStoreFromForm,
	memoryStoreFromSettings,
} from "./settings-form"

const baseSettings: Settings = {
	llmBaseUrl: "",
	llmApiKey: "",
	defaultModel: "",
	contextSize: 0,
	workspace: "",
	mcpServers: [],
}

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

describe("memoryStoreFromSettings", () => {
	it("normalizes missing Mem0 settings into the UI defaults", () => {
		expect(memoryStoreFromSettings(baseSettings)).toEqual({
			mem0: {
				userId: "assistant",
				collectionName: "assistant_memories",
				vectorStoreProvider: "pgvector",
				vectorStoreConfig: {},
				vectorDbPath: "",
				historyDbPath: "",
				disableHistory: true,
				infer: false,
				embeddingModel: "ibm-granite/granite-embedding-311m-multilingual-r2",
				embeddingBaseUrl: "",
				embeddingApiKey: "",
				embeddingDims: 768,
				llmModel: "",
				llmBaseUrl: "",
				llmApiKey: "",
				duplicateThreshold: 0.96,
			},
		})
	})

	it("converts normalized settings into editable text fields", () => {
		const form = memoryStoreFormFromSettings({
			...baseSettings,
			memoryStore: {
				mem0: {
					vectorStoreProvider: "memory",
					vectorStoreConfig: { region: "local" },
					vectorDbPath: "~/vectors.db",
					disableHistory: false,
					historyDbPath: "~/history.db",
					infer: true,
					embeddingDims: 768,
				},
			},
		})
		expect(form.vectorStoreProvider).toBe("memory")
		expect(form.vectorStoreConfigText).toBe(JSON.stringify({ region: "local" }, null, 2))
		expect(form.vectorDbPath).toBe("~/vectors.db")
		expect(form.historyEnabled).toBe(true)
		expect(form.historyDbPath).toBe("~/history.db")
		expect(form.infer).toBe(true)
		expect(form.embeddingDimsText).toBe("768")
	})
})

describe("memoryStoreFromForm", () => {
	it("builds a Mem0 store payload from editable form fields", () => {
		expect(memoryStoreFromForm({
			userId: " user-1 ",
			collectionName: " memories ",
			vectorStoreProvider: " MEMORY ",
			vectorStoreConfigText: '{"path":"local"}',
			vectorDbPath: " ~/vectors.db ",
			historyDbPath: " ~/history.db ",
			historyEnabled: true,
			infer: true,
			embeddingModel: " granite ",
			embeddingBaseUrl: " http://localhost:11434/v1 ",
			embeddingApiKey: "local-key",
			embeddingDimsText: "1536.9",
			llmModel: " qwen ",
			llmBaseUrl: " http://localhost:8080/v1 ",
			llmApiKey: "llm-key",
			duplicateThreshold: 1.4,
		})).toEqual({
			mem0: {
				userId: "user-1",
				collectionName: "memories",
				vectorStoreProvider: "memory",
				vectorStoreConfig: { path: "local" },
				vectorDbPath: "~/vectors.db",
				historyDbPath: "~/history.db",
				disableHistory: false,
				infer: true,
				embeddingModel: "granite",
				embeddingBaseUrl: "http://localhost:11434/v1",
				embeddingApiKey: "local-key",
				embeddingDims: 1536,
				llmModel: "qwen",
				llmBaseUrl: "http://localhost:8080/v1",
				llmApiKey: "llm-key",
				duplicateThreshold: 1,
			},
		})
	})

	it("omits memory-only and history paths when their modes are disabled", () => {
		const result = memoryStoreFromForm({
			userId: "",
			collectionName: "",
			vectorStoreProvider: "pgvector",
			vectorStoreConfigText: "",
			vectorDbPath: "~/vectors.db",
			historyDbPath: "~/history.db",
			historyEnabled: false,
			infer: false,
			embeddingModel: "",
			embeddingBaseUrl: "",
			embeddingApiKey: "",
			embeddingDimsText: "-3",
			llmModel: "",
			llmBaseUrl: "",
			llmApiKey: "",
			duplicateThreshold: 0.4,
		})
		expect(result.mem0?.vectorDbPath).toBeUndefined()
		expect(result.mem0?.historyDbPath).toBeUndefined()
		expect(result.mem0?.embeddingDims).toBeUndefined()
		expect(result.mem0?.disableHistory).toBe(true)
	})

	it("preserves an explicit duplicate threshold of zero", () => {
		const result = memoryStoreFromForm({
			userId: "",
			collectionName: "",
			vectorStoreProvider: "",
			vectorStoreConfigText: "",
			vectorDbPath: "",
			historyDbPath: "",
			historyEnabled: false,
			infer: false,
			embeddingModel: "",
			embeddingBaseUrl: "",
			embeddingApiKey: "",
			embeddingDimsText: "",
			llmModel: "",
			llmBaseUrl: "",
			llmApiKey: "",
			duplicateThreshold: 0,
		})
		expect(result.mem0?.duplicateThreshold).toBe(0)
	})

	it("ignores invalid vector-store JSON unless strict mode is requested", () => {
		expect(memoryStoreFromForm({
			userId: "",
			collectionName: "",
			vectorStoreProvider: "",
			vectorStoreConfigText: "[1,2,3]",
			vectorDbPath: "",
			historyDbPath: "",
			historyEnabled: false,
			infer: false,
			embeddingModel: "",
			embeddingBaseUrl: "",
			embeddingApiKey: "",
			embeddingDimsText: "",
			llmModel: "",
			llmBaseUrl: "",
			llmApiKey: "",
			duplicateThreshold: 0.96,
		}).mem0?.vectorStoreConfig).toEqual({})
	})

	it("throws invalid vector-store JSON in strict mode", () => {
		expect(() => memoryStoreFromForm({
			userId: "",
			collectionName: "",
			vectorStoreProvider: "",
			vectorStoreConfigText: "[1,2,3]",
			vectorDbPath: "",
			historyDbPath: "",
			historyEnabled: false,
			infer: false,
			embeddingModel: "",
			embeddingBaseUrl: "",
			embeddingApiKey: "",
			embeddingDimsText: "",
			llmModel: "",
			llmBaseUrl: "",
			llmApiKey: "",
			duplicateThreshold: 0.96,
		}, true)).toThrow("Mem0 vector store config must be a JSON object")
	})
})
