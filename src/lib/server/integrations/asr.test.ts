import { expect, it, vi } from "vitest"
import { audioRequest } from "../audio/engine"
import { recognitionStatus } from "./asr"
vi.mock("../audio/engine", () => ({ audioRequest: vi.fn() }))
it("returns native recognition metadata and forwards cancellation", async () => {
	const status = {
		ok: true,
		model: "Qwen3-ASR-1.7B",
		languages: ["Greek"],
		models: { repo: "Qwen/Qwen3-ASR-1.7B", revision: "pinned" },
	}
	vi.mocked(audioRequest).mockResolvedValue(status)
	const signal = new AbortController().signal
	expect(await recognitionStatus(signal)).toBe(status)
	expect(audioRequest).toHaveBeenCalledWith("recognition-status", {}, signal)
})
it("preserves native failure without replacing it or retrying", async () => {
	vi.mocked(audioRequest).mockClear()
	const failure = new Error("Configured model is not loaded; restart ASR")
	vi.mocked(audioRequest).mockRejectedValue(failure)
	await expect(recognitionStatus()).rejects.toBe(failure)
	expect(audioRequest).toHaveBeenCalledOnce()
})
