import { afterEach, expect, it, vi } from "vitest"
import { listenToSpeech } from "./listen"
import { recordAudioAsset } from "../integrations/audio-input"
const mocks = vi.hoisted(() => ({ write: vi.fn(), finish: vi.fn(), cancel: vi.fn() }))
vi.mock("../integrations/asr-stream", () => ({
	openRecognitionStream: () => mocks,
	streamTranscript: (value: unknown) => value,
}))
vi.mock("../integrations/audio-input", () => ({ recordAudioAsset: vi.fn() }))
afterEach(() => vi.resetAllMocks())
it("sends captured samples while recording and joins the final transcript afterward", async () => {
	const order: string[] = []
	mocks.write.mockImplementation(() => order.push("pcm"))
	vi.mocked(recordAudioAsset).mockImplementation((_seconds, _device, _signal, send) => {
		send?.(Buffer.alloc(2560))
		order.push("saved")
		return Promise.resolve({ asset: { id: "owned" }, peak: 0.3 } as Awaited<ReturnType<typeof recordAudioAsset>>)
	})
	mocks.finish.mockImplementation(() => {
		order.push("final")
		return Promise.resolve({ transcript: "Hello" })
	})
	expect(await listenToSpeech(5)).toMatchObject({
		asset: { id: "owned" },
		transcript: { transcript: "Hello" },
		error: null,
	})
	expect(order).toEqual(["pcm", "saved", "final"])
	expect(mocks.cancel).toHaveBeenCalledOnce()
})
it("preserves a saved recording on inference failure without recording a second time", async () => {
	vi.mocked(recordAudioAsset).mockResolvedValue({ asset: { id: "owned" } } as Awaited<
		ReturnType<typeof recordAudioAsset>
	>)
	mocks.finish.mockRejectedValue(new Error("B60 busy"))
	expect(await listenToSpeech(5)).toMatchObject({ asset: { id: "owned" }, transcript: null, error: "B60 busy" })
	expect(recordAudioAsset).toHaveBeenCalledOnce()
})
