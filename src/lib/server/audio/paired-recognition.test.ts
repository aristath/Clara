import { beforeEach, expect, it, vi } from "vitest"
import { combinedTranscript, openPairedRecognition, transcriptWords } from "./paired-recognition"
const mocks = vi.hoisted(() => ({ open: vi.fn() }))
vi.mock("../integrations/asr-stream", () => ({ openRecognitionStream: mocks.open }))
vi.mock("./voice-command", () => ({ stripWakePhrase: (text: string) => text.replace(/^Clara[. ]*/, "").trim() }))
const devices = [
	{ id: "jabra", label: "Jabra", backendIndex: 0 },
	{ id: "plantronics", label: "Plantronics", backendIndex: 1 },
]
beforeEach(() => mocks.open.mockReset())
it("deduplicates punctuation/case while preserving meaningful names, numbers and negation", () => {
	const records = devices.map((device, i) => ({
		deviceId: device.id,
		label: device.label,
		text: i ? "hello, my friend!" : "Hello my friend.",
	}))
	expect(combinedTranscript(records)).toBe("Hello my friend.")
	for (const [a, b] of [
		["4.5", "45"],
		["-5", "5"],
		["don't", "do"],
		["Eleni", "Elena"],
	])
		expect(transcriptWords(a)).not.toBe(transcriptWords(b))
	expect(
		combinedTranscript(
			records.map((record, i) => ({ ...record, text: i ? "Meet Elena at five." : "Meet Eleni at four." })),
		),
	).toContain("Plantronics: Meet Elena at five.")
})
it("opens separate backends, waits for both finals, and retains the alternatives", async () => {
	let finishSecond!: (result: { text: string }) => void
	const a = { write: vi.fn(), cancel: vi.fn(), finish: vi.fn(() => Promise.resolve({ text: "Meet Eleni." })) }
	const b = {
		write: vi.fn(),
		cancel: vi.fn(),
		finish: vi.fn(
			() =>
				new Promise<{ text: string }>((resolve) => {
					finishSecond = resolve
				}),
		),
	}
	mocks.open.mockReturnValueOnce(a).mockReturnValueOnce(b)
	const group = openPairedRecognition(devices, new AbortController().signal, vi.fn())
	expect(mocks.open.mock.calls.map((call) => call[3] as unknown)).toEqual([
		"http://127.0.0.1:8894",
		"http://127.0.0.1:8895",
	])
	const frames = new Map([
		["jabra", Buffer.from([1, 2])],
		["plantronics", Buffer.from([3, 4])],
	])
	group.write(frames)
	expect(a.write).toHaveBeenCalledWith(frames.get("jabra"))
	expect(b.write).toHaveBeenCalledWith(frames.get("plantronics"))
	const complete = vi.fn()
	const result = group.finish().then((value) => {
		complete()
		return value
	})
	await Promise.resolve()
	expect(complete).not.toHaveBeenCalled()
	finishSecond({ text: "Meet Elena." })
	const completed = await result
	expect(completed.text).toContain("Jabra: Meet Eleni.")
	expect(completed).toMatchObject({
		transcriptions: [{ text: "Meet Eleni." }, { text: "Meet Elena." }],
	})
})
it("keeps the successful transcript and reports a failed or disconnected microphone", async () => {
	const a = { write: vi.fn(), cancel: vi.fn(), finish: vi.fn(() => Promise.resolve({ text: "Clara. Hello" })) }
	const b = { write: vi.fn(), cancel: vi.fn(), finish: vi.fn() }
	mocks.open.mockReturnValueOnce(a).mockReturnValueOnce(b)
	const group = openPairedRecognition(devices, new AbortController().signal, vi.fn(), "Clara")
	group.drop("plantronics", "Disconnected")
	const result = await group.finish()
	expect(result.text).toBe("Hello")
	expect(result.transcriptions[1].error).toBe("Disconnected")
	expect(b.cancel).toHaveBeenCalledOnce()
	expect(b.finish).not.toHaveBeenCalled()
})
it("submits nothing for silence and fails explicitly when every backend fails", async () => {
	mocks.open.mockImplementation(() => ({
		write: vi.fn(),
		cancel: vi.fn(),
		finish: () => Promise.resolve({ text: "  " }),
	}))
	expect((await openPairedRecognition(devices, new AbortController().signal, vi.fn()).finish()).text).toBe("")
	mocks.open.mockImplementation(() => ({
		write: vi.fn(),
		cancel: vi.fn(),
		finish: () => Promise.reject(new Error("Offline")),
	}))
	await expect(openPairedRecognition(devices, new AbortController().signal, vi.fn()).finish()).rejects.toThrow(
		"Jabra: Offline; Plantronics: Offline",
	)
})
