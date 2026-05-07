import { afterEach, describe, expect, it, vi } from "vitest"
import { OpenMemoryStore } from "./openmemory"
import type { Settings } from "../settings"

const settings: Settings = {
	llmBaseUrl: "http://localhost:8080/v1",
	llmApiKey: "local",
	defaultModel: "local",
	contextSize: 0,
	workspace: "/tmp/assistant-test",
	mcpServers: [
		{
			name: "openmemory",
			command: "openmemory",
			env: { OPENMEMORY_URL: "http://memory.test" },
		},
	],
}

describe("OpenMemoryStore", () => {
	afterEach(() => {
		vi.unstubAllGlobals()
	})

	it("keeps backend scores as relevance, not deterministic dedup similarity", async () => {
		const fetchMock = vi.fn(async () => new Response(JSON.stringify({
			matches: [
				{
					id: "memory-1",
					content: "Related but not necessarily duplicate.",
					score: 0.91,
				},
			],
		}), {
			status: 200,
			headers: { "content-type": "application/json" },
		}))
		vi.stubGlobal("fetch", fetchMock)

		const matches = await new OpenMemoryStore(settings).searchSimilar("related query")

		expect(fetchMock).toHaveBeenCalledWith("http://memory.test/memory/query", expect.objectContaining({
			method: "POST",
		}))
		expect(matches).toEqual([
			expect.objectContaining({
				id: "memory-1",
				relevance: 0.91,
				similarity: null,
			}),
		])
	})
})
