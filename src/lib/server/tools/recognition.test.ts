import { afterEach, describe, expect, it, vi } from "vitest"
import { testTool } from "./native-tool-test-support"
import { captureAudio } from "../audio/capture"
import { audioRequest } from "../audio/engine"
import { getAssetLocalPath, saveAssetBuffer } from "../chat/assets"
import { getBuiltinToolDefinitions } from "./registry"
import { randomUUID } from "node:crypto"
import { currentUserId } from "../core/users"

vi.mock("../audio/capture", () => ({ captureAudio: vi.fn() }))
vi.mock("../audio/engine", () => ({ audioRequest: vi.fn() }))
afterEach(() => vi.resetAllMocks())
const transcribe = testTool("transcribe_audio")
const listen = testTool("listen_to_speech")

describe("Qwen speech recognition tools", () => {
	it("documents all arguments and never claims word-level timestamps", () => {
		for (const name of ["speech_inputs", "transcribe_audio", "listen_to_speech"]) {
			const definition = getBuiltinToolDefinitions().find(
				(t) => t.type === "function" && t.function.name === name,
			)!
			if (definition.type !== "function") throw new Error("Tool missing")
			expect(definition.function.description).toBeTruthy()
			for (const value of Object.values(definition.function.parameters?.properties ?? {}) as {
				description: string
			}[])
				expect(value.description).toMatch(/Optional|Conditionally required/)
		}
	})
	it("accepts an owned asset with context, language and numeric token strings", async () => {
		const asset = await saveAssetBuffer(Buffer.from("audio"), {
			filename: "owned.wav",
			mimeType: "audio/wav",
			source: "upload",
		})
		vi.mocked(audioRequest).mockResolvedValue({
			transcript: "Καλημέρα",
			language: "Greek",
			durationMs: 1000,
			transcriptionModel: "Qwen3-ASR-0.6B",
			transcriptionStatus: "complete",
			segments: [{ startMs: 0, endMs: 1000, text: "Καλημέρα" }],
		})
		await transcribe.execute({
			asset_id: asset.id,
			language: "Greek",
			context: "Clara".repeat(1000),
			max_new_tokens: "16000",
		})
		expect(audioRequest).toHaveBeenCalledWith(
			"transcribe-file",
			{
				path: getAssetLocalPath(asset.id),
				options: { language: "Greek", context: "Clara".repeat(1000), max_new_tokens: 16000 },
			},
			expect.any(AbortSignal),
		)
	})
	it.each([
		{ asset_id: "owned", max_new_tokens: 0 },
		{ asset_id: "owned", max_new_tokens: 1.5 },
	])("rejects ambiguous or invalid inputs before transcription", async (args) => {
		await expect(transcribe.execute(args)).rejects.toThrow()
		expect(audioRequest).not.toHaveBeenCalled()
	})
	it("retains the recording for a retry without attaching it when the GPU is busy", async () => {
		vi.mocked(captureAudio).mockResolvedValue({
			asset: { id: "saved" } as Awaited<ReturnType<typeof captureAudio>>["asset"],
			device: "jabra",
			microphone: "Jabra",
			durationMs: 5000,
			peak: 0.3,
			transcript: null,
			error: "B60 is busy",
		})
		const result = await listen.execute({})
		expect(result).toMatchObject({
			ok: true,
			data: { asset_id: "saved", transcriptionStatus: "error" },
		})
		expect(result).not.toHaveProperty("attachments")
		expect(captureAudio).toHaveBeenCalledTimes(1)
		expect(audioRequest).not.toHaveBeenCalled()
	})
	it("forwards cancellation and recognition options to concurrent capture/transcription", async () => {
		const controller = new AbortController()
		vi.mocked(captureAudio).mockResolvedValue({
			asset: { id: "saved" } as Awaited<ReturnType<typeof captureAudio>>["asset"],
			device: "jabra",
			microphone: "Jabra",
			durationMs: 5000,
			peak: 0.3,
			error: null,
			transcript: {
				transcript: "Hello",
				language: "en",
				durationMs: 5000,
				transcriptionModel: "Qwen3-ASR-0.6B",
				transcriptionStatus: "complete",
				segments: [],
			},
		})
		const output = await listen.execute(
			{ duration_seconds: "5", language: "English" },
			{ signal: controller.signal },
		)
		expect(captureAudio).toHaveBeenCalledWith(5, undefined, expect.any(AbortSignal), { language: "English" })
		expect(output).toHaveProperty("text", "Hello")
		expect(output).not.toHaveProperty("attachments")
	})
	it("cancels the same active capture and replays its failure without recording again", async () => {
		const controller = new AbortController()
		let physical: AbortSignal | undefined
		vi.mocked(captureAudio).mockImplementationOnce((_seconds, _device, signal) => {
			physical = signal
			return new Promise((_resolve, reject) => {
				signal!.addEventListener(
					"abort",
					() => reject(new Error("Capture cancelled", { cause: signal!.reason })),
					{ once: true },
				)
			})
		})
		const context = {
			signal: controller.signal,
			invocation: {
				callId: randomUUID(),
				owner: { userId: currentUserId(), runId: randomUUID(), workspace: process.cwd() },
			},
		}
		const rejected = expect(listen.execute({}, context)).rejects.toThrow()
		await vi.waitFor(() => expect(captureAudio).toHaveBeenCalledOnce())
		controller.abort(new Error("Controlled capture cancellation"))
		await rejected
		await vi.waitFor(() => expect(physical?.aborted).toBe(true))
		// Wait for the native owner to retain the terminal failure before ACK.
		await expect(listen.execute({}, { ...context, signal: undefined })).rejects.toThrow()
		expect(captureAudio).toHaveBeenCalledOnce()
	})
})
