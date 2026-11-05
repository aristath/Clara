import { afterEach, expect, it, vi } from "vitest"
import type { MemoryRecallPreview, Settings } from "@clara/shared"
import * as settings from "$lib/server/core/settings"
import * as embeddings from "$lib/server/embeddings"
import * as configurationModule from "$lib/server/memory/markdown-config"
import type { MarkdownMemoryEngine, EngineDocument, EngineResults } from "$lib/server/memory/markdown-engine"
import { POST } from "./route"

const configuration = {
	memoryEngine: "legacy",
	memoryStore: { embeddingModel: "preview-fixture", embeddingDims: 768 },
	memoryContext: {
		enabled: true,
		user: { limit: 3, minScore: 0.6 },
		assistant: { limit: 1, minScore: 0.8 },
		timeoutMs: 1800,
	},
} as Settings
function setup() {
	vi.spyOn(embeddings, "embedTextBatch").mockResolvedValue([Array.from({ length: 768 }, (_, i) => (i === 0 ? 1 : 0))])
	vi.spyOn(settings, "loadSettings").mockResolvedValue(configuration)
	const items = [
		{ id: "low", score: 0.2 },
		{ id: "a", score: 0.9 },
		{ id: "extra", score: 0.95 },
		{ id: "b", score: 0.8 },
		{ id: "c", score: 0.7 },
	]
	const search = vi.fn().mockResolvedValue({
		results: [{ mode: "semantic", items } as EngineResults],
		documents: items.map(
			(hit) => ({ record: { id: hit.id, body: `Complete memory ${hit.id}.` } }) as EngineDocument,
		),
	})
	vi.spyOn(configurationModule, "markdownMemoryEngine").mockReturnValue({
		run: search,
	} as unknown as MarkdownMemoryEngine)
	return search
}
const request = (body: unknown) =>
	POST({
		request: new Request("http://test/api/memory/recall-preview", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		}),
	} as Parameters<typeof POST>[0])
afterEach(() => vi.restoreAllMocks())

it("ranks every result, including above-threshold memories beyond the configured limit", async () => {
	const search = setup()
	const result = (await (await request({ text: "A message about my garden." })).json()) as MemoryRecallPreview
	expect(search).toHaveBeenCalledWith(
		"search-many",
		expect.objectContaining({
			queries: [
				expect.objectContaining({
					text: "A message about my garden.",
					mode: "semantic",
					limit: Number.MAX_SAFE_INTEGER,
				}),
			],
		}),
		{ timeoutMs: 1800 },
	)
	expect(result.candidates.map((c) => c.id)).toEqual(["extra", "a", "b", "c", "low"])
	expect(result.candidates.map((c) => c.reason)).toEqual([
		"included",
		"included",
		"included",
		"outside_limit",
		"outside_limit",
	])
	expect(result.candidates[3].score).toBeGreaterThan(result.minScore)
	expect(result).toMatchObject({ role: "user", status: "ready", limit: 3, minScore: 0.6 })
})
it("uses Clara's policy to annotate the whole ranked catalogue and strips reasoning", async () => {
	const search = setup()
	const result = (await (
		await request({ text: "<think>private reasoning</think>\nThe visible reply.", role: "assistant" })
	).json()) as MemoryRecallPreview
	expect(search).toHaveBeenCalledWith(
		"search-many",
		expect.objectContaining({
			queries: [expect.objectContaining({ text: "The visible reply.", limit: Number.MAX_SAFE_INTEGER })],
		}),
		expect.anything(),
	)
	expect(result.candidates).toHaveLength(5)
	expect(result.candidates.filter((c) => c.reason === "included")).toHaveLength(1)
	expect(result.limit).toBe(1)
	expect(result.minScore).toBe(0.8)
})
it("marks a candidate below threshold even inside the top-N window", async () => {
	setup()
	vi.mocked(settings.loadSettings).mockResolvedValue({
		...configuration,
		memoryContext: { ...configuration.memoryContext, user: { limit: 3, minScore: 0.85 } },
	})
	const result = (await (await request({ text: "A message" })).json()) as MemoryRecallPreview
	expect(result.candidates[2].reason).toBe("below_threshold")
	expect(result.candidates).toHaveLength(5)
})
it.each([{ enabled: false }, { user: { limit: 0, minScore: 0.6 } }])(
	"still shows all scores when automatic recall is off: %j",
	async (memoryContext) => {
		const search = setup()
		vi.mocked(settings.loadSettings).mockResolvedValue({ ...configuration, memoryContext })
		const result = (await (await request({ text: "A message" })).json()) as MemoryRecallPreview
		expect(search).toHaveBeenCalled()
		expect(result.status).toBe("disabled")
		expect(result.candidates).toHaveLength(5)
		expect(result.candidates.every((c) => c.reason === "disabled")).toBe(true)
	},
)
it("has no hidden 100-result cap", async () => {
	const search = setup()
	const items = Array.from({ length: 150 }, (_, i) => ({ id: String(i), score: 1 - i / 150 }))
	search.mockResolvedValue({
		results: [{ mode: "semantic", items }],
		documents: items.map((hit) => ({ record: { id: hit.id, body: `Memory ${hit.id}.` } })),
	})
	const result = (await (await request({ text: "A message" })).json()) as MemoryRecallPreview
	expect(result.candidates).toHaveLength(150)
	expect(result.candidates.at(-1)?.id).toBe("149")
})
it("surfaces a semantic outage rather than presenting lexical matches as automatic recall", async () => {
	setup().mockRejectedValue(new Error("Semantic memory recall unavailable"))
	await expect(request({ text: "A message" })).rejects.toThrow("Semantic memory recall unavailable")
})
it.each([{ text: "" }, { text: 17 }, { text: "A message", role: "system" }])(
	"validates the test message: %j",
	async (body) => {
		await expect(request(body)).rejects.toMatchObject({ status: 400 })
	},
)
