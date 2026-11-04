import { modelTestEndpoint } from "../llm/http-test-support"
import { describe, expect, it, vi } from "vitest"
import { checkLLMHealth, fetchModelContextWindow } from "./llm"

describe("LLM model contexts", () => {
	it("discovers vision and context capabilities through aliases without hardcoding default", async () => {
		const fetchMock = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify([
						{ id: "custom-vision", profile: "vision", context: 262144 },
						{ id: "plain-text", profile: "chat", context: 8192 },
					]),
				),
			)
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify([
						{ alias: "balanced", target: "custom-vision" },
						{ alias: "default", target: "balanced" },
						{ alias: "broken", target: "gone" },
						{ alias: "cycle", target: "cycle" },
					]),
				),
			)
		const endpoint = await modelTestEndpoint(async (url, init) =>
			typeof url === "string" && url.endsWith("/v1/models") ? Response.json({ data: [] }) : fetchMock(url, init),
		)
		try {
			const models = await checkLLMHealth(endpoint, "local")
			expect(models.modelCapabilities?.default).toMatchObject({ multimodal: true, contextWindow: 262144 })
			expect(models.modelCapabilities?.["plain-text"]?.multimodal).toBe(false)
			expect(models.modelCapabilities?.broken).toBeUndefined()
			expect(models.modelCapabilities?.cycle).toBeUndefined()
		} finally {
			fetchMock.mockRestore()
		}
	})
	it("uses the last known model window when router metadata is temporarily unavailable", async () => {
		const fetchMock = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(
				new Response(JSON.stringify([{ id: "cached-model", context: 131_072 }]), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
			.mockResolvedValueOnce(new Response("[]", { status: 200 }))
			.mockRejectedValueOnce(new Error("router unavailable"))
		const endpoint = await modelTestEndpoint(fetchMock)
		try {
			const signal = new AbortController().signal
			expect(await fetchModelContextWindow(endpoint, "local", "cached-model", signal)).toBe(131_072)
			expect(await fetchModelContextWindow(endpoint, "local", "cached-model", signal)).toBe(131_072)
		} finally {
			fetchMock.mockRestore()
		}
	})

	it("invalidates a cached window when an authoritative response drops the model", async () => {
		const fetchMock = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(new Response(JSON.stringify([{ id: "removed-model", context: 65_536 }])))
			.mockResolvedValueOnce(new Response("[]"))
			.mockResolvedValueOnce(new Response("[]"))
			.mockResolvedValueOnce(new Response("[]"))
		const endpoint = await modelTestEndpoint(fetchMock)
		try {
			const signal = new AbortController().signal
			expect(await fetchModelContextWindow(endpoint, "local", "removed-model", signal)).toBe(65_536)
			expect(await fetchModelContextWindow(endpoint, "local", "removed-model", signal)).toBeUndefined()
		} finally {
			fetchMock.mockRestore()
		}
	})

	it("bounds metadata discovery when the router never responds", async () => {
		let fetchSignal: AbortSignal | undefined
		const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(
			(_input, init) =>
				new Promise<Response>((_resolve, reject) => {
					fetchSignal = init?.signal as AbortSignal | undefined
					fetchSignal?.addEventListener(
						"abort",
						() =>
							reject(
								fetchSignal?.reason instanceof Error
									? fetchSignal.reason
									: new Error("metadata discovery aborted"),
							),
						{ once: true },
					)
				}),
		)
		const endpoint = await modelTestEndpoint(fetchMock)
		try {
			await expect(
				fetchModelContextWindow(endpoint, "local", "hung-model", new AbortController().signal, 5),
			).resolves.toBeUndefined()
			await vi.waitFor(() => expect(fetchSignal?.aborted).toBe(true))
		} finally {
			fetchMock.mockRestore()
		}
	})

	it("discovers context capacity from an OpenAI-compatible model descriptor", async () => {
		const fetchMock = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(new Response("not found", { status: 404 }))
			.mockResolvedValueOnce(new Response(JSON.stringify({ id: "generic-model", max_model_len: 49_152 })))
		const endpoint = await modelTestEndpoint(fetchMock)
		try {
			await expect(
				fetchModelContextWindow(endpoint, "secret", "generic-model", new AbortController().signal),
			).resolves.toBe(49_152)
			expect(fetchMock.mock.calls[1]?.[0]).toBe("http://fixture/v1/models/generic-model")
		} finally {
			fetchMock.mockRestore()
		}
	})

	it("returns unknown when a compatible descriptor has no capacity field", async () => {
		const fetchMock = vi
			.fn<typeof globalThis.fetch>()
			.mockResolvedValueOnce(new Response("not found", { status: 404 }))
			.mockResolvedValueOnce(new Response(JSON.stringify({ id: "opaque-model" })))
		const endpoint = await modelTestEndpoint(fetchMock)
		try {
			await expect(
				fetchModelContextWindow(endpoint, "local", "opaque-model", new AbortController().signal),
			).resolves.toBeUndefined()
		} finally {
			fetchMock.mockRestore()
		}
	})
})
