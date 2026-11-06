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
	memoryContext: { enabled: true },
} satisfies Settings
function setup(
	items: songya.SongyaRecall["items"] = [
		{ id: "direct", score: 0.9, content: "Direct evidence", reason: "semantic" },
		{
			id: "connected",
			score: null,
			content: "Connected evidence",
			reason: "connection",
			origin_id: "direct",
			depth: 1,
			path: [{ from: "direct", to: "connected", type: "related_to" }],
		},
	],
) {
	vi.spyOn(settings, "loadSettings").mockResolvedValue(configuration)
	return vi
		.spyOn(songya, "songyaRecall")
		.mockResolvedValue([{ mode: "semantic", status: "ready", incomplete: false, items }])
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
it("shows Songya's exact results, including connected records without semantic scores", async () => {
	const query = setup()
	const result = (await (await request({ text: "My garden" })).json()) as MemoryRecallPreview
	expect(query).toHaveBeenCalledWith(configuration, ["My garden"])
	expect(result.candidates.map((c) => c.id)).toEqual(["direct", "connected"])
	expect(result.candidates[1]).toMatchObject({ reason: "connection", score: null, origin_id: "direct", depth: 1 })
	expect(result).not.toHaveProperty("minScore")
	expect(result).not.toHaveProperty("limit")
	expect(result).not.toHaveProperty("timeoutMs")
})
it("normalizes visible assistant text without imposing a role-specific policy", async () => {
	const query = setup()
	await request({ text: "<think>private reasoning</think>\nThe visible reply.", role: "assistant" })
	expect(query).toHaveBeenCalledWith(configuration, ["The visible reply."])
})
it("does not locally threshold or cap the server's response", async () => {
	setup(
		Array.from({ length: 150 }, (_, i) => ({
			id: String(i),
			score: 0.01,
			reason: "semantic",
			content: "Server-selected evidence",
		})),
	)
	const result = (await (await request({ text: "message" })).json()) as MemoryRecallPreview
	expect(result.candidates).toHaveLength(150)
})
it("keeps the invocation switch without requesting recall when disabled", async () => {
	const query = setup()
	vi.mocked(settings.loadSettings).mockResolvedValue({ ...configuration, memoryContext: { enabled: false } })
	const result = (await (await request({ text: "message" })).json()) as MemoryRecallPreview
	expect(query).not.toHaveBeenCalled()
	expect(result.status).toBe("disabled")
})
it("reports service failures as unavailable", async () => {
	setup().mockRejectedValue(new Error("temporarily unavailable"))
	const result = (await (await request({ text: "message" })).json()) as MemoryRecallPreview
	expect(result.status).toBe("unavailable")
	expect(result.diagnostics).toContain("temporarily unavailable")
})
it("validates message and role", async () => {
	setup()
	await expect(request({ text: "message", role: "system" })).rejects.toMatchObject({ status: 400 })
	await expect(request({ text: " " })).rejects.toMatchObject({ status: 400 })
})
