import { afterEach, describe, expect, it, vi } from "vitest"
import { __resetMemoryStoreCacheForTests, createMemoryStore } from "./factory"
import type { Settings } from "$lib/types/settings"

const baseSettings: Settings = {
	llmBaseUrl: "http://localhost:8080/v1",
	llmApiKey: "local",
	defaultModel: "local-model",
	contextSize: 0,
	workspace: "/tmp/assistant-test",
	mcpServers: [],
	memoryStore: {
		backend: "markdown",
		mem0: {
			userId: "user-1",
			embeddingDims: 768,
			infer: false,
			disableHistory: true,
		},
	},
}

afterEach(() => {
	__resetMemoryStoreCacheForTests()
})

describe("createMemoryStore", () => {
	it.each([undefined, "mem0"] as const)("never falls back to Mem0 for backend %s", (backend) => {
		// Check before and after caching a supported store; stale caches cannot bypass selection.
		const unsupported = { ...baseSettings, memoryStore: { backend } }
		expect(() => createMemoryStore(unsupported)).toThrow("Select Markdown files in Settings > Memory")
		createMemoryStore(baseSettings)
		expect(() => createMemoryStore(unsupported)).toThrow("Select Markdown files in Settings > Memory")
	})

	it("returns the same instance for identical config", () => {
		const a = createMemoryStore(baseSettings)
		const b = createMemoryStore(baseSettings)
		expect(a).toBe(b)
	})

	it("returns the same instance when irrelevant settings change", () => {
		const a = createMemoryStore(baseSettings)
		const b = createMemoryStore({ ...baseSettings, workspace: "/tmp/different" })
		expect(a).toBe(b)
	})

	it("returns a new instance when the userId changes", () => {
		const a = createMemoryStore(baseSettings)
		const b = createMemoryStore({
			...baseSettings,
			memoryStore: {
				backend: "markdown",
				mem0: { ...baseSettings.memoryStore?.mem0, userId: "other" },
			},
		})
		expect(a).not.toBe(b)
	})

	it("disposes the replaced instance, not the new cached instance, when config changes", async () => {
		const a = createMemoryStore(baseSettings)
		const disposeA = vi.fn().mockResolvedValue(undefined)
		a.dispose = disposeA

		const b = createMemoryStore({
			...baseSettings,
			memoryStore: {
				backend: "markdown",
				mem0: { ...baseSettings.memoryStore?.mem0, userId: "other" },
			},
		})
		const disposeB = vi.fn().mockResolvedValue(undefined)
		b.dispose = disposeB

		await new Promise<void>((resolve) => setImmediate(resolve))

		expect(disposeA).toHaveBeenCalledTimes(1)
		expect(disposeB).not.toHaveBeenCalled()
		expect(
			createMemoryStore({
				...baseSettings,
				memoryStore: {
					backend: "markdown",
					mem0: { ...baseSettings.memoryStore?.mem0, userId: "other" },
				},
			}),
		).toBe(b)
	})

	it("returns a new instance when the embedding model changes", () => {
		const a = createMemoryStore(baseSettings)
		const b = createMemoryStore({
			...baseSettings,
			memoryStore: {
				backend: "markdown",
				mem0: { ...baseSettings.memoryStore?.mem0, embeddingModel: "different-model" },
			},
		})
		expect(a).not.toBe(b)
	})

	it("returns a new instance when the LLM base url changes", () => {
		const a = createMemoryStore(baseSettings)
		const b = createMemoryStore({ ...baseSettings, llmBaseUrl: "http://elsewhere:9999/v1" })
		expect(a).not.toBe(b)
	})

	it("returns a fresh instance after the cache is reset", () => {
		const a = createMemoryStore(baseSettings)
		__resetMemoryStoreCacheForTests()
		const b = createMemoryStore(baseSettings)
		expect(a).not.toBe(b)
	})

	it("returns the same instance across many calls (sanity check for thrash regression)", () => {
		const first = createMemoryStore(baseSettings)
		for (let i = 0; i < 100; i++) {
			expect(createMemoryStore(baseSettings)).toBe(first)
		}
	})

	it("returns a new instance when the collection name changes", () => {
		const a = createMemoryStore(baseSettings)
		const b = createMemoryStore({
			...baseSettings,
			memoryStore: {
				backend: "markdown",
				mem0: { ...baseSettings.memoryStore?.mem0, collectionName: "other_collection" },
			},
		})
		expect(a).not.toBe(b)
	})

	it("returns a new instance when the embedding API key changes", () => {
		const a = createMemoryStore(baseSettings)
		const b = createMemoryStore({
			...baseSettings,
			memoryStore: {
				backend: "markdown",
				mem0: { ...baseSettings.memoryStore?.mem0, embeddingApiKey: "other-key" },
			},
		})
		expect(a).not.toBe(b)
	})

	it("returns a new instance when the LLM model changes", () => {
		const a = createMemoryStore(baseSettings)
		const b = createMemoryStore({
			...baseSettings,
			memoryStore: {
				backend: "markdown",
				mem0: { ...baseSettings.memoryStore?.mem0, llmModel: "other-llm-model" },
			},
		})
		expect(a).not.toBe(b)
	})

	it("returns a new instance when the vector store provider changes", () => {
		const a = createMemoryStore(baseSettings)
		const b = createMemoryStore({
			...baseSettings,
			memoryStore: {
				backend: "markdown",
				mem0: { ...baseSettings.memoryStore?.mem0, vectorStoreProvider: "qdrant" },
			},
		})
		expect(a).not.toBe(b)
	})

	it("returns a new instance when the pgvector connection details change", () => {
		const a = createMemoryStore({
			...baseSettings,
			memoryStore: {
				backend: "markdown",
				mem0: {
					...baseSettings.memoryStore?.mem0,
					vectorStoreConfig: { host: "127.0.0.1", port: 5432, dbname: "clara_memories" },
				},
			},
		})
		const b = createMemoryStore({
			...baseSettings,
			memoryStore: {
				backend: "markdown",
				mem0: {
					...baseSettings.memoryStore?.mem0,
					vectorStoreConfig: { host: "127.0.0.1", port: 5433, dbname: "clara_memories" },
				},
			},
		})
		expect(a).not.toBe(b)
	})

	it("returns a new instance when the duplicate threshold changes", () => {
		const a = createMemoryStore({
			...baseSettings,
			memoryStore: {
				backend: "markdown",
				mem0: { ...baseSettings.memoryStore?.mem0, duplicateThreshold: 0.96 },
			},
		})
		const b = createMemoryStore({
			...baseSettings,
			memoryStore: {
				backend: "markdown",
				mem0: { ...baseSettings.memoryStore?.mem0, duplicateThreshold: 0.92 },
			},
		})
		expect(a).not.toBe(b)
	})

	it("returns the same instance when settings are structurally equal but distinct objects", () => {
		const a = createMemoryStore({ ...baseSettings })
		const b = createMemoryStore({ ...baseSettings })
		expect(a).toBe(b)
	})
})
