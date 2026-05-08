import { afterEach, describe, expect, it, vi } from "vitest"
import type { Settings } from "$lib/types/settings"
import { normalizePgvectorConfig } from "./config"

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

describe("normalizePgvectorConfig", () => {
	it("defaults to the local-first multilingual Granite embedding setup", () => {
		vi.stubEnv("PGVECTOR_EMBEDDING_MODEL", "")
		vi.stubEnv("PGVECTOR_EMBEDDING_DIMS", "")

		const config = normalizePgvectorConfig(settings)

		expect(config.embeddingModel).toBe("ibm-granite/granite-embedding-311m-multilingual-r2")
		expect(config.embeddingDims).toBe(768)
		expect(config.duplicateThreshold).toBe(0.96)
	})
})
