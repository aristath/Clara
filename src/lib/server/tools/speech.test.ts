import { beforeAll, afterAll, beforeEach, afterEach, describe, expect, it, vi } from "vitest"
import { createServer, type Server } from "node:http"
import { once } from "node:events"
import { randomUUID } from "node:crypto"
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import runtime from "../core/runtime-config"
import { runWithUserContext, userDataDir } from "../core/users"
import { CLARA_DIR } from "../core/paths"
import { settingsMutation } from "../core/settings-engine"
import type { DeviceSettings } from "$lib/types/settings"
import { domainObservations } from "../core/domain-client"
import { getAsset, getAssetPath, saveAssetBuffer } from "../chat/assets"
import { visibleMediaRecords } from "../chat/media-catalog"
import { playSpeech } from "../integrations/speech-replay"
import { playSpeechOnDisplay } from "../display/client"
import { testTool, settleTestTools } from "./native-tool-test-support"
import type { ToolContext, ToolResult } from "./types"
import { enableTestCoreEffects } from "../../../server/test-core-owner"

vi.mock("../integrations/speech-replay", async (original) => ({
	...(await original<typeof import("../integrations/speech-replay")>()),
	playSpeech: vi.fn(),
}))
vi.mock("../display/client", async (original) => ({
	...(await original<typeof import("../display/client")>()),
	playSpeechOnDisplay: vi.fn(),
}))
let server: Server, directory: string, reference: string, user: string
const originalURL = runtime.services.ttsBaseUrl
const prepared: Record<string, unknown>[] = [],
	clones: Record<string, unknown>[] = []
let streams = 0,
	failPreparation = -1,
	cloneFormat = "clara-qwen3-tts-clone-v1"
const asUser = <T>(fn: () => T) => runWithUserContext(user, fn)
const execute = (name: string, args: Record<string, unknown>, ctx?: ToolContext) =>
	asUser(() => testTool(name).execute(args, ctx))
const speech = { execute: (args: Record<string, unknown>, ctx?: ToolContext) => execute("generate_speech", args, ctx) }
const records = () => asUser(() => visibleMediaRecords())
async function autoPlay(value: boolean) {
	const previous = await settingsMutation<DeviceSettings>("load-device")
	await settingsMutation("save-device", { value: { ...previous, audioAutoPlay: value } })
}
beforeAll(async () => {
	server = createServer((request, response) => {
		void (async () => {
			let bytes = ""
			for await (const chunk of request) bytes += String(chunk)
			const input = bytes ? (JSON.parse(bytes) as Record<string, unknown>) : {}
			response.setHeader("content-type", "application/json")
			if (request.url === "/v1/voices") return response.end('{"voices":["Serena"]}')
			if (request.url === "/v1/voice-clone-prompt") {
				clones.push(input)
				return response.end(JSON.stringify({ format: cloneFormat }))
			}
			if (request.url === "/v1/audio/speech/prepare") {
				prepared.push(input)
				if (prepared.length === failPreparation) return response.writeHead(503).end("Backend unavailable")
				return response.end(JSON.stringify({ input: { ...input, seed: 7 } }))
			}
			if (request.url === "/v1/audio/speech/stream") {
				streams++
				response.setHeader("content-type", "application/x-ndjson")
				return response.end(
					JSON.stringify({ type: "audio", pcm: Buffer.alloc(48000).toString("base64") }) +
						"\n" +
						JSON.stringify({ type: "done", metadata: { device: "cpu", sample_rate: 24000 } }) +
						"\n",
				)
			}
			response.writeHead(404).end()
		})().catch((error: unknown) => response.destroy(error instanceof Error ? error : new Error(String(error))))
	})
	server.listen(0, "127.0.0.1")
	await once(server, "listening")
	const address = server.address()
	if (!address || typeof address === "string") throw new Error("Missing speech fixture address")
	runtime.services.ttsBaseUrl = `http://127.0.0.1:${address.port}`
})
afterAll(async () => {
	runtime.services.ttsBaseUrl = originalURL
	server.closeAllConnections()
	await new Promise<void>((resolve) => server.close(() => resolve()))
})
beforeEach(async () => {
	user = "speech-" + randomUUID().slice(0, 8)
	directory = mkdtempSync(join(tmpdir(), "clara-native-speech-"))
	reference = join(directory, "ref.wav")
	writeFileSync(reference, "ref")
	prepared.length = clones.length = 0
	streams = 0
	failPreparation = -1
	cloneFormat = "clara-qwen3-tts-clone-v1"
	vi.mocked(playSpeech).mockReset().mockResolvedValue({ finish_reason: "stop" })
	vi.mocked(playSpeechOnDisplay).mockReset().mockResolvedValue({ output: "phone", finish_reason: "stop" })
	await enableTestCoreEffects(CLARA_DIR)
	await autoPlay(true)
})
afterEach(async () => {
	try {
		await settleTestTools()
	} finally {
		rmSync(directory, { recursive: true, force: true })
		rmSync(userDataDir(user), { recursive: true, force: true })
	}
})

describe("speech tools", () => {
	it("returns chat speech as message-owned replay data without a media asset", async () => {
		expect(await speech.execute({ text: "Hello from this chat." }, { sessionId: "chat" })).toMatchObject({
			ok: true,
			data: { speech: true },
			attachments: [{ transcript: "Hello from this chat.", speech: { mode: "custom", language: "English" } }],
		})
		expect(records()).toHaveLength(0)
	})
	it("embeds a compact clone prompt rather than the reference recording", async () => {
		await speech.execute(
			{ text: "Hi", mode: "clone", reference_path: reference, x_vector_only_mode: true },
			{ sessionId: "chat" },
		)
		expect(prepared[0]).toMatchObject({ voice_clone_prompt: { format: "clara-qwen3-tts-clone-v1" } })
		expect(prepared[0]).not.toHaveProperty("reference_audio")
		expect(records()).toHaveLength(0)
	})
	it("forwards every supported generation control including coerced numeric and boolean representations", async () => {
		await speech.execute({
			text: "Hello",
			do_sample: false,
			top_k: "0",
			top_p: 0.8,
			temperature: 0.7,
			repetition_penalty: 1.1,
			max_new_tokens: 4096,
		})
		expect(prepared[0]).toMatchObject({
			do_sample: false,
			top_k: 0,
			top_p: 0.8,
			temperature: 0.7,
			repetition_penalty: 1.1,
			max_new_tokens: 4096,
		})
	})
	it.each([
		{ top_p: 0 },
		{ top_p: 1.1 },
		{ temperature: 0 },
		{ repetition_penalty: -1 },
		{ top_k: -1 },
		{ top_k: 1.5 },
		{ max_new_tokens: 8193 },
		{ max_new_tokens: 1 },
		{ do_sample: "unknown" },
	])("rejects invalid generation controls before inference: %j", async (controls) => {
		await expect(speech.execute({ text: "Hello", ...controls })).rejects.toThrow()
		expect(prepared).toHaveLength(0)
	})
	it("clones using speaker embedding only without requiring a transcript", async () => {
		await speech.execute({ text: "Hello", mode: "clone", reference_path: reference, x_vector_only_mode: true })
		expect(clones[0]).toMatchObject({
			x_vector_only_mode: true,
			reference_audio: Buffer.from("ref").toString("base64"),
		})
		expect(prepared[0]).toMatchObject({ voice_clone_prompt: { format: "clara-qwen3-tts-clone-v1" } })
	})
	it("creates an owned JSON prompt and loads it for reuse without resubmitting reference audio", async () => {
		cloneFormat = "clone"
		const result = (await execute("create_speech_clone_prompt", {
			reference_path: reference,
			reference_text: "Hello",
		})) as ToolResult
		const id = result.data!.voice_clone_prompt as string
		expect(result).toMatchObject({ ok: true })
		expect(asUser(() => getAsset(id))?.mimeType).toBe("application/vnd.clara.voice-clone-prompt+json")
		expect(playSpeech).not.toHaveBeenCalled()
		await speech.execute({ text: "Again", mode: "clone", voice_clone_prompt: id })
		expect(prepared[0]).toMatchObject({ voice_clone_prompt: { format: "clone" } })
		expect(clones).toHaveLength(1)
		await expect(
			speech.execute({ text: "Again", mode: "clone", voice_clone_prompt: id, reference_path: reference }),
		).rejects.toThrow(/replaces/)
		await expect(
			speech.execute({ text: "Again", mode: "clone", voice_clone_prompt: "another-user" }),
		).rejects.toThrow(/owned/)
	})
	it("saves batch recipes in order and stops after a later preparation failure", async () => {
		failPreparation = 2
		const result = (await speech.execute({
			text: ["One", "Two"],
			voice: ["Serena", "Ryan"],
			filename: "batch.json",
		})) as ToolResult
		expect(result).toMatchObject({ ok: true, attachments: [{ transcript: "One" }] })
		expect(result.text).toContain("Batch stopped after 1")
		expect(records().map(({ record }) => record.filename)).toEqual(["batch-1.json"])
		await expect(speech.execute({ text: ["One", "Two"], voice: ["Serena", "Ryan", "Aiden"] })).rejects.toThrow(
			/match/,
		)
	})
	it("saves a replay recipe before playback and delivers its transcript", async () => {
		vi.mocked(playSpeech).mockImplementationOnce(() => {
			const [record] = records()
			expect(record.record).toMatchObject({
				filename: "clara-speech.json",
				mimeType: "audio/vnd.clara.speech+json",
			})
			expect(
				JSON.parse(
					readFileSync(
						asUser(() => getAssetPath(record.record.id))!,
						"utf8",
					),
				),
			).toMatchObject({ text: "Hello from Clara.", mode: "custom", language: "English" })
			return Promise.resolve({ finish_reason: "stop" })
		})
		expect(await speech.execute({ text: "Hello from Clara." })).toMatchObject({
			ok: true,
			data: { played: true },
			attachments: [{ transcript: "Hello from Clara." }],
		})
		expect(playSpeech).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ text: "Hello from Clara." }),
			expect.any(AbortSignal),
			expect.any(Object),
		)
	})
	it("retains a recipe after playback failure without claiming success or automatically retrying", async () => {
		vi.mocked(playSpeech).mockRejectedValue(new Error("Output disconnected"))
		const result = (await speech.execute({ text: "Hello" })) as ToolResult
		expect(result).toMatchObject({
			ok: false,
			data: { played: false },
			attachments: [{ assetId: expect.any(String) as unknown }],
		})
		expect(result.text).toContain("Output disconnected")
		expect(playSpeech).toHaveBeenCalledTimes(1)
		expect(records()).toHaveLength(1)
	})
	it("keeps an explicit Stop distinct from completed playback", async () => {
		vi.mocked(playSpeech).mockRejectedValue(new Error("Playback stopped"))
		expect(await speech.execute({ text: "Hello" })).toMatchObject({ ok: true, data: { played: false } })
	})
	it("saves a recipe without synthesis when automatic playback is disabled", async () => {
		await autoPlay(false)
		expect(await speech.execute({ text: "Hello" })).toMatchObject({ ok: true, data: { played: false } })
		expect(playSpeech).not.toHaveBeenCalled()
		expect(records()).toHaveLength(1)
		expect(streams).toBe(0)
	})
	it("lists the installed backend voices", async () => {
		expect(await execute("speech_voices", {})).toContain('{"voices":["Serena"]}')
	})
	it.each([
		{ text: "" },
		{ text: "a".repeat(2001) },
		{ text: "hi", mode: "unknown" },
		{ text: "hi", mode: "clone" },
		{ text: "hi", mode: "clone", reference_path: "/ref.wav", reference_text: "hi", instructions: "fast" },
		{ text: "hi", mode: "design", instructions: "gentle", voice: "Ryan" },
		{ text: "hi", reference_path: "/ref.wav" },
		{ text: "hi", filename: "../out.wav" },
		{ text: "hi", instructions: "a".repeat(1001) },
	])("rejects unsupported inputs before inference: %j", async (args) => {
		await expect(
			speech.execute({ ...args, ...("reference_path" in args ? { reference_path: reference } : {}) }),
		).rejects.toThrow()
		expect(prepared).toHaveLength(0)
	})
	it("forwards a bounded local reference as bytes for cloning, rather than a URL", async () => {
		await speech.execute({ text: "Hello", mode: "clone", reference_path: reference, reference_text: "Reference" })
		expect(clones[0]).toMatchObject({
			reference_audio: Buffer.from("ref").toString("base64"),
			reference_text: "Reference",
		})
		expect(prepared[0]).toMatchObject({ mode: "clone", voice_clone_prompt: { format: "clara-qwen3-tts-clone-v1" } })
	})
	it("regenerates a saved designed recipe as a bounded clone reference in memory", async () => {
		reference = join(directory, "design.json")
		writeFileSync(reference, JSON.stringify({ text: "Reference", mode: "design", language: "English" }))
		await speech.execute({ text: "Hello", mode: "clone", reference_path: reference, reference_text: "Reference" })
		const wav = Buffer.from(clones[0].reference_audio as string, "base64")
		expect(wav.toString("ascii", 0, 4)).toBe("RIFF")
		expect(wav.length).toBe(48044)
		expect(streams).toBe(1)
		expect(records()).toHaveLength(1)
		expect(records()[0].record.mimeType).toBe("audio/vnd.clara.speech+json")
	})
	it("does not synthesize after cancellation and repairs publication without repeating accepted preparation", async () => {
		await expect(speech.execute({ text: "hi" }, { signal: AbortSignal.abort() })).rejects.toThrow()
		expect(prepared).toHaveLength(0)
		await asUser(() =>
			saveAssetBuffer(Buffer.from("seed"), { filename: "seed.txt", mimeType: "text/plain", source: "tool" }),
		)
		const assets = join(userDataDir(user), "assets")
		renameSync(assets, assets + ".held")
		let pending: Promise<string | ToolResult> | undefined
		try {
			pending = speech.execute({ text: "hi" })
			await vi.waitFor(() =>
				expect(domainObservations().active.some((row) => row.stage === "speech-publish")).toBe(true),
			)
			expect(prepared).toHaveLength(1)
			expect(playSpeech).not.toHaveBeenCalled()
		} finally {
			if (existsSync(assets + ".held")) renameSync(assets + ".held", assets)
			await pending
		}
		expect(prepared).toHaveLength(1)
		expect(playSpeech).toHaveBeenCalledTimes(1)
	})
})

it("routes speech to the phone and respects automatic playback", async () => {
	await speech.execute({ text: "Hello", output: "phone" }, { sessionId: "chat" })
	expect(playSpeechOnDisplay).toHaveBeenCalledTimes(1)
	expect(playSpeech).not.toHaveBeenCalled()
	await autoPlay(false)
	await speech.execute({ text: "Hello", output: "phone" }, { sessionId: "chat" })
	expect(playSpeechOnDisplay).toHaveBeenCalledTimes(1)
	await expect(speech.execute({ text: "Hello", output: "invented" })).rejects.toThrow()
})
