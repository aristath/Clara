import { afterEach, expect, it, vi } from "vitest"
import type { MemoryRecallPreview, Settings } from "@clara/shared"
import * as settings from "$lib/server/core/settings"
import * as embeddings from "$lib/server/embeddings"
import * as factory from "$lib/server/memory/factory"
import type { MemoryStore } from "$lib/server/memory/store"
import { POST } from "./route"

const configuration = {
	memoryStore: { backend: "markdown" },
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
	const search = vi.fn<MemoryStore["search"]>().mockResolvedValue([
		{ id: "a", content: "A matching complete memory.", relevance: 0.9, similarity: 0.9 },
		{ id: "b", content: "A lower ranked memory.", relevance: 0.5, similarity: 0.5 },
		{ id: "a", content: "A matching complete memory.", relevance: 0.85, similarity: 0.85 },
		{ id: "extra", content: "No backfill beyond the configured candidates.", relevance: 0.95, similarity: 0.95 },
	])
	vi.spyOn(factory, "createMemoryStore").mockReturnValue({ search } as unknown as MemoryStore)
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
it("uses the automatic lookup options and thresholds, including duplicate suppression and no backfill", async () => {
	const search = setup()
	const result = (await (await request({ text: "A message about my garden." })).json()) as MemoryRecallPreview
	expect(search).toHaveBeenCalledWith(
		"A message about my garden.",
		expect.objectContaining({
			limit: 3,
			timeoutMs: 1800,
			requireSemantic: true,
		}),
	)
	expect(result.candidates.map((c) => c.reason)).toEqual(["included", "below_threshold", "duplicate"])
	expect(result.candidates.map((c) => c.id)).toEqual(["a", "b", "a"])
	expect(result).toMatchObject({ role: "user", status: "ready", limit: 3, minScore: 0.6 })
})
it("extracts only visible Clara words and uses her own recall limits", async () => {
	const search = setup()
	const result = (await (
		await request({ text: "<think>private reasoning</think>\nThe visible reply.", role: "assistant" })
	).json()) as MemoryRecallPreview
	expect(search.mock.calls[0][0]).toBe("The visible reply.")
	expect(search.mock.calls[0][1]).toMatchObject({ limit: 1 })
	expect(result.candidates).toHaveLength(1)
	expect(result.minScore).toBe(0.8)
})
it.each([{ enabled: false }, { user: { limit: 0, minScore: 0.6 } }])(
	"does not retrieve when recall is disabled: %j",
	async (memoryContext) => {
		const search = setup()
		vi.mocked(settings.loadSettings).mockResolvedValue({ ...configuration, memoryContext })
		expect(((await (await request({ text: "A message" })).json()) as MemoryRecallPreview).status).toBe("disabled")
		expect(search).not.toHaveBeenCalled()
	},
)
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
