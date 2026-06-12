import { describe, expect, it } from "vitest"
import { normalizeMemoryProvenance, normalizeMemoryStoreMetadata } from "./provenance"

describe("memory provenance metadata", () => {
	it("normalizes the app-owned provenance contract without dropping caller metadata", () => {
		expect(
			normalizeMemoryStoreMetadata({
				content: "Durable fact",
				tags: ["research"],
				metadata: {
					sector: "macro",
					provenance: {
						source: "external",
						sourceUrl: " https://example.com/article ",
						sourceRunId: "run-1",
						confidence: 2,
						ignored: "not part of the contract",
					},
				},
			}),
		).toEqual({
			tags: ["research"],
			provenance: {
				source: "external",
				sourceUrl: "https://example.com/article",
				sourceRunId: "run-1",
				confidence: 1,
			},
		})
	})

	it("does not invent provenance when callers provide only arbitrary metadata", () => {
		expect(
			normalizeMemoryStoreMetadata({
				content: "Durable fact",
				metadata: { source_url: "https://example.com/old-shape" },
			}),
		).toEqual({ source_url: "https://example.com/old-shape" })
	})

	it("drops empty or invalid provenance objects", () => {
		expect(normalizeMemoryProvenance({ source: "  ", confidence: Number.NaN })).toBeUndefined()
		expect(
			normalizeMemoryStoreMetadata({ content: "Durable fact", metadata: { provenance: { source: "" } } }),
		).toBeUndefined()
	})
})
