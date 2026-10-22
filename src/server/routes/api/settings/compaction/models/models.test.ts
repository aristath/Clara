import { afterEach, expect, it, vi } from "vitest"
import { GET } from "./route"

vi.mock("$lib/server/integrations/subconcious", () => ({
	subconciousConnection: () => Promise.resolve({ baseUrl: "http://router.test/v1", apiKey: "key" }),
}))
afterEach(() => vi.unstubAllGlobals())

it("lists unloaded router models and aliases using the same connection as compaction", async () => {
	const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation((url) =>
		Promise.resolve(
			Response.json(
				typeof url === "string" && url.endsWith("/api/models")
					? [{ id: "gemma-cpu", name: "Gemma CPU", state: "idle" }]
					: [
							{ alias: "subconcious", target: "gemma-cpu" },
							{ alias: "unassigned", target: "" },
						],
			),
		),
	)
	vi.stubGlobal("fetch", fetch)
	expect(await (await GET()).json()).toEqual({
		models: [
			{ id: "subconcious", name: "subconcious → gemma-cpu" },
			{ id: "gemma-cpu", name: "Gemma CPU" },
		],
	})
	expect(fetch.mock.calls.map(([url]) => url).sort()).toEqual([
		"http://router.test/api/aliases",
		"http://router.test/api/models",
	])
	expect(fetch.mock.calls[0][1]?.headers).toEqual({ authorization: "Bearer key" })
})

it("reports router failures instead of returning an apparently empty inventory", async () => {
	vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("unavailable", { status: 503 })))
	await expect(GET()).rejects.toMatchObject({ status: 502 })
})
