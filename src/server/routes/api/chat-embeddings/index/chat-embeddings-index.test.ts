import { describe, expect, it, vi, beforeEach } from "vitest"

const indexRecentMessagesMock = vi.hoisted(() => vi.fn())
const loadSettingsMock = vi.hoisted(() => vi.fn())

vi.mock("$lib/server/chat/search", () => ({
	indexRecentMessages: indexRecentMessagesMock,
}))

vi.mock("$lib/server/core/settings", () => ({
	loadSettings: loadSettingsMock,
}))

const route = await import("./route")

beforeEach(() => {
	indexRecentMessagesMock.mockReset()
	loadSettingsMock.mockReset()
	loadSettingsMock.mockResolvedValue({ defaultModel: "test-model" })
	indexRecentMessagesMock.mockResolvedValue({ indexed: 0, skipped: 0 })
})

function request(body: unknown): Request {
	return new Request("http://test/api/chat-embeddings/index", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	})
}

describe("chat embedding index API", () => {
	it("rejects invalid limits before loading settings", async () => {
		await expect(
			route.POST({
				request: request({ limit: "many" }),
			} as unknown as Parameters<typeof route.POST>[0]),
		).rejects.toMatchObject({ status: 400 })

		expect(loadSettingsMock).not.toHaveBeenCalled()
		expect(indexRecentMessagesMock).not.toHaveBeenCalled()
	})
})
