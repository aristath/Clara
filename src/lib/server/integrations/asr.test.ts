import { afterEach, expect, it, vi } from "vitest"
import { recognitionStatus } from "./asr"

vi.mock("../audio/config", () => ({
	audioConfig: () => ({
		baseURL: "http://127.0.0.1:8894",
		model: "Qwen/Qwen3-ASR-1.7B",
		limits: { maxResponseBytes: 67108864, metadataTimeoutSeconds: 120 },
	}),
}))
afterEach(() => vi.unstubAllGlobals())
it("reads pinned recognition metadata with cancellation", async () => {
	const status = {
		ok: true,
		model: "Qwen3-ASR-1.7B",
		languages: ["Greek"],
		models: { repo: "Qwen/Qwen3-ASR-1.7B", revision: "pinned" },
	}
	const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(status))
	vi.stubGlobal("fetch", fetch)
	expect(await recognitionStatus(new AbortController().signal)).toEqual(status)
	expect(fetch).toHaveBeenCalledOnce()
	expect(fetch.mock.calls[0][1]?.signal).toBeInstanceOf(AbortSignal)
})
it("rejects unpinned backend metadata", async () => {
	vi.stubGlobal(
		"fetch",
		vi.fn(() => Promise.resolve(Response.json({ ok: true, languages: ["Greek"], models: {} }))),
	)
	await expect(recognitionStatus()).rejects.toThrow(/Invalid ASR metadata/)
})
