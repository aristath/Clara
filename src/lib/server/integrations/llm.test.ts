import { describe, expect, it, vi } from "vitest"
import { addAliasModelContexts, fetchModelContextWindow, fetchRouterModelContexts } from "./llm"

describe("LLM model contexts", () => {
	it("discovers vision and context capabilities through aliases without hardcoding default", async () => {
		const fetchMock = vi
			.spyOn(globalThis, "fetch")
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
		try {
			const models = await fetchRouterModelContexts(
				"http://capabilities.test/v1",
				"local",
				new AbortController().signal,
			)
			expect(models?.capabilities.default).toMatchObject({ multimodal: true, contextWindow: 262144 })
			expect(models?.capabilities["plain-text"].multimodal).toBe(false)
			expect(models?.capabilities.broken).toBeUndefined()
			expect(models?.capabilities.cycle).toBeUndefined()
		} finally {
			fetchMock.mockRestore()
		}
	})
	it("projects physical model context windows through alias chains", () => {
		expect(
			addAliasModelContexts({ "qwen3.8-27b": 65_536 }, [
				{ alias: "balanced", target: "qwen3.8-27b" },
				{ alias: "default", target: "balanced" },
			]),
		).toEqual({ "qwen3.8-27b": 65_536, balanced: 65_536, default: 65_536 })
	})

	it("ignores broken and cyclic aliases", () => {
		expect(
			addAliasModelContexts({ physical: 8_192 }, [
				{ alias: "a", target: "b" },
				{ alias: "b", target: "a" },
				{ alias: "missing", target: "gone" },
			]),
		).toEqual({ physical: 8_192 })
	})

	it("uses the last known model window when router metadata is temporarily unavailable", async () => {
		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(
				new Response(JSON.stringify([{ id: "cached-model", context: 131_072 }]), {
					status: 200,
					headers: { "Content-Type": "application/json" },
				}),
			)
			.mockResolvedValueOnce(new Response("[]", { status: 200 }))
			.mockRejectedValueOnce(new Error("router unavailable"))
		try {
			const signal = new AbortController().signal
			expect(await fetchModelContextWindow("http://cache-test.invalid/v1", "local", "cached-model", signal)).toBe(
				131_072,
			)
			expect(await fetchModelContextWindow("http://cache-test.invalid/v1", "local", "cached-model", signal)).toBe(
				131_072,
			)
		} finally {
			fetchMock.mockRestore()
		}
	})

	it("invalidates a cached window when an authoritative response drops the model", async () => {
		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(new Response(JSON.stringify([{ id: "removed-model", context: 65_536 }])))
			.mockResolvedValueOnce(new Response("[]"))
			.mockResolvedValueOnce(new Response("[]"))
			.mockResolvedValueOnce(new Response("[]"))
		try {
			const signal = new AbortController().signal
			expect(
				await fetchModelContextWindow("http://removed-cache.invalid/v1", "local", "removed-model", signal),
			).toBe(65_536)
			expect(
				await fetchModelContextWindow("http://removed-cache.invalid/v1", "local", "removed-model", signal),
			).toBeUndefined()
		} finally {
			fetchMock.mockRestore()
		}
	})

	it("expires a cached window instead of trusting stale capacity indefinitely", async () => {
		const now = vi.spyOn(Date, "now").mockReturnValue(1_000)
		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(new Response(JSON.stringify([{ id: "expired-model", context: 262_144 }])))
			.mockResolvedValueOnce(new Response("[]"))
			.mockRejectedValueOnce(new Error("router unavailable"))
		try {
			const signal = new AbortController().signal
			expect(
				await fetchModelContextWindow("http://expired-cache.invalid/v1", "local", "expired-model", signal),
			).toBe(262_144)
			now.mockReturnValue(61_001)
			expect(
				await fetchModelContextWindow("http://expired-cache.invalid/v1", "local", "expired-model", signal),
			).toBeUndefined()
		} finally {
			fetchMock.mockRestore()
			now.mockRestore()
		}
	})

	it("bounds metadata discovery when the router never responds", async () => {
		let fetchSignal: AbortSignal | undefined
		const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(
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
		try {
			await expect(
				fetchModelContextWindow(
					"http://hung-metadata.invalid/v1",
					"local",
					"hung-model",
					new AbortController().signal,
					5,
				),
			).resolves.toBeUndefined()
			expect(fetchSignal?.aborted).toBe(true)
		} finally {
			fetchMock.mockRestore()
		}
	})

	it("discovers context capacity from an OpenAI-compatible model descriptor", async () => {
		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(new Response("not found", { status: 404 }))
			.mockResolvedValueOnce(new Response(JSON.stringify({ id: "generic-model", max_model_len: 49_152 })))
		try {
			await expect(
				fetchModelContextWindow(
					"http://generic-provider.invalid/v1",
					"secret",
					"generic-model",
					new AbortController().signal,
				),
			).resolves.toBe(49_152)
			expect(fetchMock.mock.calls[1]?.[0]).toBe("http://generic-provider.invalid/v1/models/generic-model")
		} finally {
			fetchMock.mockRestore()
		}
	})

	it("returns unknown when a compatible descriptor has no capacity field", async () => {
		const fetchMock = vi
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(new Response("not found", { status: 404 }))
			.mockResolvedValueOnce(new Response(JSON.stringify({ id: "opaque-model" })))
		try {
			await expect(
				fetchModelContextWindow(
					"http://opaque.invalid/v1",
					"local",
					"opaque-model",
					new AbortController().signal,
				),
			).resolves.toBeUndefined()
		} finally {
			fetchMock.mockRestore()
		}
	})
})
