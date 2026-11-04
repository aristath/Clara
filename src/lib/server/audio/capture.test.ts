import { beforeEach, expect, it, vi } from "vitest"
import { audioRequest } from "./engine"
import { saveProducedAssetFile } from "../chat/assets"
import { captureAudio } from "./capture"
import { GoTransportError } from "../core/go-engine"
vi.mock("./engine", () => ({ audioRequest: vi.fn() }))
vi.mock("../chat/assets", () => ({ saveProducedAssetFile: vi.fn() }))
vi.mock("../core/settings", () => ({ loadDeviceSettings: () => ({ audioInputDevices: ["selected"] }) }))
const captured = {
	id: "native",
	path: "/retained/microphone.wav",
	device: "selected",
	microphone: "Microphone",
	durationMs: 5000,
	peak: 0.4,
}
beforeEach(() => {
	vi.resetAllMocks()
	vi.mocked(audioRequest).mockImplementation((op) =>
		Promise.resolve(op === "capture" ? captured : op === "finish-recognition" ? { transcript: "Hello" } : null),
	)
	vi.mocked(saveProducedAssetFile).mockResolvedValue({ id: "saved" } as Awaited<
		ReturnType<typeof saveProducedAssetFile>
	>)
})
it("publishes captured audio before releasing recording and finishing recognition", async () => {
	const order: string[] = []
	vi.mocked(audioRequest).mockImplementation((op) => {
		order.push(op)
		return Promise.resolve(
			op === "capture" ? captured : op === "finish-recognition" ? { transcript: "Hello" } : null,
		)
	})
	vi.mocked(saveProducedAssetFile).mockImplementation(() => {
		order.push("publish")
		return Promise.resolve({ id: "saved" } as Awaited<ReturnType<typeof saveProducedAssetFile>>)
	})
	expect(await captureAudio(5, undefined, undefined, {})).toMatchObject({
		asset: { id: "saved" },
		device: "selected",
		transcript: { transcript: "Hello" },
		error: null,
	})
	expect(order).toEqual(["capture", "publish", "confirm-capture", "finish-recognition", "discard-capture"])
	expect(audioRequest).toHaveBeenCalledWith(
		"capture",
		expect.objectContaining({ seconds: 5, device: "selected", recognize: true }),
		undefined,
	)
	expect(saveProducedAssetFile).toHaveBeenCalledWith(
		captured.path,
		"clara-microphone.wav",
		"audio/wav",
		expect.any(String),
	)
})
it("preserves the published recording on recognition failure without recording again", async () => {
	vi.mocked(audioRequest).mockImplementation((op) =>
		op === "finish-recognition"
			? Promise.reject(new Error("ASR busy"))
			: Promise.resolve(op === "capture" ? captured : null),
	)
	expect(await captureAudio(5, "selected", undefined, {})).toMatchObject({
		asset: { id: "saved" },
		transcript: null,
		error: "ASR busy",
	})
	expect(vi.mocked(audioRequest).mock.calls.filter(([op]) => op === "capture")).toHaveLength(1)
})
it("salvages completed PCM when scratch finalization fails", async () => {
	vi.mocked(audioRequest).mockImplementation((op) =>
		op === "capture"
			? Promise.reject(Object.assign(new Error("flush failed"), { result: captured }))
			: Promise.resolve(null),
	)
	const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
	try {
		expect(await captureAudio(5)).toMatchObject({ asset: { id: "saved" }, device: "selected" })
		expect(saveProducedAssetFile).toHaveBeenCalledOnce()
	} finally {
		warn.mockRestore()
	}
})
it("keeps the produced file and cancels recognition when publication needs manual repair", async () => {
	vi.mocked(saveProducedAssetFile).mockRejectedValue(new Error("Repair unavailable storage"))
	await expect(captureAudio(5)).rejects.toThrow(captured.path)
	expect(audioRequest).toHaveBeenCalledWith("cancel-capture", { captureId: expect.any(String) as unknown })
	expect(vi.mocked(audioRequest).mock.calls.some(([op]) => op === "discard-capture")).toBe(false)
})
it("does not publish incomplete capture or turn cancellation into successful audio", async () => {
	vi.mocked(audioRequest).mockImplementation((op) =>
		op === "capture" ? Promise.reject(new Error("Microphone recording cancelled")) : Promise.resolve(null),
	)
	await expect(captureAudio(5)).rejects.toThrow("cancelled")
	expect(saveProducedAssetFile).not.toHaveBeenCalled()
})
it("recovers retained PCM after worker loss without repeating physical capture", async () => {
	vi.mocked(audioRequest).mockImplementation((op) =>
		op === "capture"
			? Promise.reject(new GoTransportError("worker lost"))
			: Promise.resolve(op === "recover-capture" ? captured : null),
	)
	const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined)
	try {
		expect(await captureAudio(5)).toMatchObject({ asset: { id: "saved" }, device: "selected" })
		expect(vi.mocked(audioRequest).mock.calls.filter(([op]) => op === "capture")).toHaveLength(1)
		expect(audioRequest).toHaveBeenCalledWith("recover-capture", {
			captureId: expect.any(String) as unknown,
			seconds: 5,
			device: "selected",
		})
	} finally {
		warn.mockRestore()
	}
})
