import { describe, expect, it, vi } from "vitest"
import { EmbeddingBatchTooLargeError, embedTextBatch, embedTexts, type EmbeddingConfig } from "./embeddings"

const config: EmbeddingConfig = {
	model: "test-embedding",
	dimensions: 2,
}

describe("embedTextBatch", () => {
	it("returns an empty result without calling the embedding service", async () => {
		const embedder = vi.fn(() => Promise.reject(new Error("embedder should not be called")))

		await expect(embedTextBatch([], config, embedder)).resolves.toEqual([])
		expect(embedder).not.toHaveBeenCalled()
	})

	it("splits batch-size failures sequentially", async () => {
		const activeBatchSizes: number[] = []
		let active = 0
		const embedder = vi.fn((texts: string[]) => {
			active++
			activeBatchSizes.push(active)
			try {
				if (texts.length > 1) throw new EmbeddingBatchTooLargeError()
				return Promise.resolve(texts.map(() => [1, 0]))
			} finally {
				active--
			}
		})

		const vectors = await embedTextBatch(["a", "b"], config, embedder)

		expect(vectors).toEqual([
			[1, 0],
			[1, 0],
		])
		expect(embedder).toHaveBeenCalledTimes(3)
		expect(Math.max(...activeBatchSizes)).toBe(1)
	})

	it("does not split permanent embedding failures", async () => {
		const embedder = vi.fn(() => Promise.reject(new Error("embedding service offline")))

		await expect(embedTextBatch(["a", "b", "c", "d"], config, embedder)).rejects.toThrow(
			"embedding service offline",
		)
		expect(embedder).toHaveBeenCalledTimes(1)
	})
})

describe("embedTexts", () => {
	it("returns an empty result without issuing an HTTP request", async () => {
		const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("fetch should not be called"))

		try {
			await expect(embedTexts([], config)).resolves.toEqual([])
			expect(fetchSpy).not.toHaveBeenCalled()
		} finally {
			fetchSpy.mockRestore()
		}
	})
})
