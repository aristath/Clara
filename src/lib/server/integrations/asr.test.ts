import { afterEach, describe, expect, it, vi } from "vitest"
import { recognizeWav, recognitionStatus } from "./asr"

vi.mock("node:fs/promises", () => ({
	stat: () => Promise.resolve({ size: 100 }),
	readFile: () => Promise.resolve(Buffer.alloc(100)),
}))
afterEach(() => vi.unstubAllGlobals())
const result = {
	transcript: "Hello",
	language: "English",
	durationMs: 1000,
	transcriptionModel: "Qwen3-ASR-0.6B",
	transcriptionStatus: "complete",
	segments: [{ startMs: 0, endMs: 1000, text: "Hello" }],
}

describe("Qwen recognition client", () => {
	it("makes one private submission with context and cancellation", async () => {
		const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json(result))
		vi.stubGlobal("fetch", fetch)
		await expect(
			recognizeWav("private.wav", { language: "English", context: "Clara" }, new AbortController().signal),
		).resolves.toMatchObject({ ...result, language: "en" })
		expect(fetch).toHaveBeenCalledTimes(1)
		expect(JSON.parse(fetch.mock.calls[0][1]!.body as string)).toMatchObject({
			language: "English",
			context: "Clara",
		})
	})
	it("reports recognition contention without retrying or falling back", async () => {
		const fetch = vi.fn(() => Promise.resolve(Response.json({ detail: "busy" }, { status: 409 })))
		vi.stubGlobal("fetch", fetch)
		await expect(recognizeWav("private.wav")).rejects.toThrow(/Recognition is busy/)
		expect(fetch).toHaveBeenCalledTimes(1)
	})
	it.each([
		{ ...result, segments: [{ startMs: -1, endMs: 1000, text: "bad" }] },
		{ ...result, transcriptionModel: "whisper" },
	])("rejects malformed transcripts or the wrong model", async (bad) => {
		vi.stubGlobal(
			"fetch",
			vi.fn(() => Promise.resolve(Response.json(bad))),
		)
		await expect(recognizeWav("private.wav")).rejects.toThrow(/Invalid ASR/)
	})
	it("requires pinned model identity from the backend", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(() => Promise.resolve(Response.json({ ok: true, languages: ["Greek"], models: {} }))),
		)
		await expect(recognitionStatus()).rejects.toThrow(/Invalid ASR/)
	})
})
