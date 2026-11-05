import { afterEach, expect, it, vi } from "vitest"
import type { MemoryRecallPreview, Settings } from "@clara/shared"
import * as settings from "$lib/server/core/settings"
import * as songya from "$lib/server/memory/songya"
import { POST } from "./route"

const configuration = {
	llmBaseUrl: "http://unused",
	llmApiKey: "",
	defaultModel: "fixture",
	mcpServers: [],
	workspace: "/tmp",
	memoryContext: {
		enabled: true,
		user: { limit: 3, minScore: 0.6 },
		assistant: { limit: 1, minScore: 0.8 },
		timeoutMs: 1800,
	},
} satisfies Settings
function response(
	items = [
		{ id: "extra", score: 0.95 },
		{ id: "a", score: 0.9 },
		{ id: "b", score: 0.8 },
		{ id: "c", score: 0.7 },
		{ id: "low", score: 0.2 },
	],
) {
	return [
		{
			mode: "semantic",
			incomplete: false,
			items: items.map((hit) => ({ ...hit, hash: "fixture", content: `Complete memory ${hit.id}.` })),
		},
	]
}
function setup() {
	vi.spyOn(settings, "loadSettings").mockResolvedValue(configuration)
	return vi.spyOn(songya, "songyaQuery").mockResolvedValue(response())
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

it("annotates Songya's whole ranked catalogue without backfilling outside the configured limit", async () => {
	const query = setup()
	const result = (await (await request({ text: "A message about my garden." })).json()) as MemoryRecallPreview
	expect(query).toHaveBeenCalledWith(
		configuration,
		"recall",
		expect.objectContaining({ queries: [{ text: "A message about my garden.", limit: Number.MAX_SAFE_INTEGER }] }),
	)
	expect(result.candidates.map((c) => c.id)).toEqual(["extra", "a", "b", "c", "low"])
	expect(result.candidates.map((c) => c.reason)).toEqual([
		"included",
		"included",
		"included",
		"outside_limit",
		"outside_limit",
	])
	expect(result).toMatchObject({ role: "user", status: "ready", limit: 3, minScore: 0.6 })
})
it("uses Clara's policy and strips reasoning from the query", async () => {
	const query = setup()
	const result = (await (
		await request({ text: "<think>private reasoning</think>\nThe visible reply.", role: "assistant" })
	).json()) as MemoryRecallPreview
	expect(query).toHaveBeenCalledWith(
		configuration,
		"recall",
		expect.objectContaining({ queries: [{ text: "The visible reply.", limit: Number.MAX_SAFE_INTEGER }] }),
	)
	expect(result.candidates.filter((c) => c.reason === "included")).toHaveLength(1)
	expect(result).toMatchObject({ limit: 1, minScore: 0.8 })
})
it("marks a candidate below threshold inside the top-N window", async () => {
	setup()
	vi.mocked(settings.loadSettings).mockResolvedValue({
		...configuration,
		memoryContext: { ...configuration.memoryContext, user: { limit: 3, minScore: 0.85 } },
	})
	const result = (await (await request({ text: "A message" })).json()) as MemoryRecallPreview
	expect(result.candidates[2].reason).toBe("below_threshold")
})
it.each([{ enabled: false }, { user: { limit: 0, minScore: 0.6 } }])(
	"does not request recall when disabled: %j",
	async (memoryContext) => {
		const query = setup()
		vi.mocked(settings.loadSettings).mockResolvedValue({ ...configuration, memoryContext })
		const result = (await (await request({ text: "A message" })).json()) as MemoryRecallPreview
		expect(query).not.toHaveBeenCalled()
		expect(result).toMatchObject({ status: "disabled", candidates: [] })
	},
)
it("has no hidden 100-result cap", async () => {
	setup().mockResolvedValue(response(Array.from({ length: 150 }, (_, i) => ({ id: String(i), score: 1 - i / 150 }))))
	const result = (await (await request({ text: "A message" })).json()) as MemoryRecallPreview
	expect(result.candidates).toHaveLength(150)
})
it("reports an unavailable semantic service without presenting lexical matches as recollections", async () => {
	setup().mockRejectedValue(new Error("Songya unavailable"))
	const result = (await (await request({ text: "A message" })).json()) as MemoryRecallPreview
	expect(result).toMatchObject({ status: "unavailable", candidates: [], diagnostics: ["Songya unavailable"] })
})
it.each([{ text: "" }, { text: 17 }, { text: "A message", role: "system" }])(
	"validates the test message: %j",
	async (body) => {
		await expect(request(body)).rejects.toMatchObject({ status: 400 })
	},
)
