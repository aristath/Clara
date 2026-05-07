import { afterEach, describe, expect, it, vi } from "vitest"
import type { Settings } from "$lib/types/settings"
import { normalizeMem0Config } from "./config"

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

		expect(config.embeddingModel).toBe("ibm-granite/granite-embedding-311m-multilingual-r2")
		expect(config.embeddingDims).toBe(768)
		expect(config.duplicateThreshold).toBe(0.96)
	})
})
