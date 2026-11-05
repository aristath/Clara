import { afterEach, describe, expect, it, vi } from "vitest"
import { __resetMemoryStoreCacheForTests, createMemoryStore } from "./factory"
import type { Settings } from "$lib/types/settings"

const baseSettings: Settings = {
	memoryEngine: "legacy",
	llmBaseUrl: "http://localhost:8080/v1",
	llmApiKey: "local",
	defaultModel: "local-model",
	contextSize: 0,
	workspace: "/tmp/assistant-test",
	mcpServers: [],
	memoryStore: { userId: "user-1", embeddingDims: 768 },
}

afterEach(() => {
	__resetMemoryStoreCacheForTests()
})

describe("createMemoryStore", () => {
	it("opens Markdown storage by default and reuses it without a backend selector", () => {
		const defaults = { ...baseSettings, memoryStore: undefined }
		const store = createMemoryStore(defaults)
		expect(store.backend).toBe("markdown")
		expect(createMemoryStore({ ...defaults, memoryStore: {} })).toBe(store)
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
			memoryStore: { ...baseSettings.memoryStore, userId: "other" },
		})
		expect(a).not.toBe(b)
	})

	it("disposes the replaced instance, not the new cached instance, when config changes", async () => {
		const a = createMemoryStore(baseSettings)
		const disposeA = vi.fn().mockResolvedValue(undefined)
		a.dispose = disposeA

		const b = createMemoryStore({
			...baseSettings,
			memoryStore: { ...baseSettings.memoryStore, userId: "other" },
		})
		const disposeB = vi.fn().mockResolvedValue(undefined)
		b.dispose = disposeB

		await new Promise<void>((resolve) => setImmediate(resolve))

		expect(disposeA).toHaveBeenCalledTimes(1)
		expect(disposeB).not.toHaveBeenCalled()
		expect(
			createMemoryStore({
				...baseSettings,
				memoryStore: { ...baseSettings.memoryStore, userId: "other" },
			}),
		).toBe(b)
	})

	it("returns a new instance when the embedding model changes", () => {
		const a = createMemoryStore(baseSettings)
		const b = createMemoryStore({
			...baseSettings,
			memoryStore: { ...baseSettings.memoryStore, embeddingModel: "different-model" },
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
			memoryStore: { ...baseSettings.memoryStore, collectionName: "other_collection" },
		})
		expect(a).not.toBe(b)
	})

	it("returns a new instance when the embedding API key changes", () => {
		const a = createMemoryStore(baseSettings)
		const b = createMemoryStore({
			...baseSettings,
			memoryStore: { ...baseSettings.memoryStore, embeddingApiKey: "other-key" },
		})
		expect(a).not.toBe(b)
	})

	it("returns a new instance when the duplicate threshold changes", () => {
		const a = createMemoryStore({
			...baseSettings,
			memoryStore: { ...baseSettings.memoryStore, duplicateThreshold: 0.96 },
		})
		const b = createMemoryStore({
			...baseSettings,
			memoryStore: { ...baseSettings.memoryStore, duplicateThreshold: 0.92 },
		})
		expect(a).not.toBe(b)
	})

	it("returns the same instance when settings are structurally equal but distinct objects", () => {
		const a = createMemoryStore({ ...baseSettings })
		const b = createMemoryStore({ ...baseSettings })
		expect(a).toBe(b)
	})
})
