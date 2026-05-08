import { afterEach, describe, expect, it, vi } from "vitest"
import type { Settings } from "$lib/types/settings"
import { mem0MemoryConfig, normalizeMem0Config, normalizedVectorStoreConfig } from "./config"

const settings: Settings = {
	llmBaseUrl: "http://localhost:8080/v1",
	llmApiKey: "local",
	defaultModel: "local-model",
	contextSize: 0,
	workspace: "/tmp/assistant-test",
	mcpServers: [],
}

afterEach(() => {
	vi.unstubAllEnvs()
})

describe("normalizeMem0Config", () => {
	it("defaults to the local-first multilingual Granite embedding setup", () => {
		vi.stubEnv("MEM0_EMBEDDING_MODEL", "")
		vi.stubEnv("MEM0_EMBEDDING_DIMS", "")

		const config = normalizeMem0Config(settings)

		expect(config.userId).toBe("user-1")
		expect(config.vectorStoreProvider).toBe("pgvector")
		expect(config.embedderProvider).toBe("openai")
		expect(config.embeddingModel).toBe("ibm-granite/granite-embedding-311m-multilingual-r2")
		expect(config.embeddingBaseUrl).toBe("http://127.0.0.1:8091/v1")
		expect(config.embeddingApiKey).toBe("local")
		expect(config.embeddingDims).toBe(768)
		expect(config.disableHistory).toBe(true)
		expect(config.infer).toBe(false)
		expect(config.duplicateThreshold).toBe(0.96)
	})

	it("builds a Mem0 config that uses pgvector as the Mem0 vector store", () => {
		const config = normalizeMem0Config({
			...settings,
			memoryStore: {
				mem0: {
					userId: "user-1",
					vectorStoreConfig: {
						host: "192.168.1.10",
						port: 5433,
						user: "mem0",
						password: "secret",
						dbname: "memories",
					},
					embeddingBaseUrl: "http://127.0.0.1:8091/v1",
					embeddingApiKey: "local",
					embeddingModel: "granite",
					embeddingDims: 768,
				},
			},
		})

		expect(normalizedVectorStoreConfig(config)).toMatchObject({
			host: "192.168.1.10",
			port: 5433,
			user: "mem0",
			password: "secret",
			dbname: "memories",
			collectionName: "assistant_memories",
			embeddingModelDims: 768,
		})
		expect(mem0MemoryConfig(config)).toMatchObject({
			disableHistory: true,
			embedder: {
				provider: "openai",
				config: {
					baseURL: "http://127.0.0.1:8091/v1",
					apiKey: "local",
					model: "granite",
					embeddingDims: 768,
				},
			},
			vectorStore: {
				provider: "pgvector",
				config: {
					host: "192.168.1.10",
					port: 5433,
					user: "mem0",
					password: "secret",
					dbname: "memories",
					collectionName: "assistant_memories",
					embeddingModelDims: 768,
				},
			},
		})
	})
})
