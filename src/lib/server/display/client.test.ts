import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
const state = vi.hoisted(() => ({
	token: "test-dedicated-token-that-is-long-enough",
	config: { url: "http://phone:8789", token: "test-dedicated-token-that-is-long-enough" },
	session: null as Record<string, unknown> | null,
	link: { link: "approved", id: "public-chat" },
	status: { online: true, mode: "face", availability: "available", audio_playing: false },
}))
vi.mock("node:fs/promises", () => ({
	readFile: vi.fn((path: string) =>
		Promise.resolve(JSON.stringify(path.endsWith("phone-display-link.json") ? state.link : state.config)),
	),
	stat: vi.fn(() => Promise.resolve({ size: 3 })),
}))
vi.mock("node:fs", () => ({ existsSync: vi.fn(() => false), createReadStream: vi.fn(() => new ReadableStream()) }))
vi.mock("node:child_process", () => ({
	execFile: vi.fn(
		(_cmd: string, _args: string[], _opts: object, cb: (err: null, out: string, stderr: string) => void) =>
			cb(null, "", ""),
	),
}))
vi.mock("../files/atomic", () => ({ writeAtomicFile: vi.fn() }))
vi.mock("../chat/file-store", () => ({ chatStore: () => ({ session: vi.fn(() => state.session) }) }))
vi.mock("../chat/privacy", () => ({ sessionIsPrivate: (s: Record<string, unknown>) => s.private === true }))
vi.mock("../core/users", () => ({
	DEFAULT_USER_ID: "ari",
	runWithUserContext: (_user: string, fn: () => unknown) => fn(),
}))
vi.mock("../core/paths", () => ({ SHARED_DIR: "/state/shared" }))
vi.mock("../chat/assets", () => ({ getAsset: vi.fn(), getAssetLocalPath: vi.fn(() => "/owned-asset") }))
vi.mock("../integrations/tts", () => ({
	prepareSpeech: vi.fn((x: unknown) => Promise.resolve(x)),
	speechAudio: vi.fn(),
}))
import { execFile } from "node:child_process"
import { getAsset } from "../chat/assets"
import { prepareSpeech, speechAudio } from "../integrations/tts"
import {
	attention,
	displayConfiguration,
	displayStatus,
	openDisplayChat,
	playSpeechOnDisplay,
	setDisplay,
} from "./client"
const fetcher = vi.fn<typeof fetch>()
beforeEach(() => {
	vi.stubGlobal("fetch", fetcher)
	fetcher.mockImplementation(() => Promise.resolve(new Response(JSON.stringify(state.status))))
	state.config = { url: "http://phone:8789", token: state.token }
	state.session = { id: "public-chat", archived_at: null, meta: null }
	state.status.availability = "available"
})
afterEach(() => {
	vi.clearAllMocks()
	vi.unstubAllGlobals()
})
describe("physical display boundaries", () => {
	it("fails offline without inventing a successful display", async () => {
		fetcher.mockRejectedValueOnce(new Error("unplugged"))
		expect(await displayStatus()).toMatchObject({ online: false, error: "unplugged" })
	})
	it("rejects unsafe config URLs and invalid commands before sending", async () => {
		state.config.url = "http://user:pass@phone"
		await expect(displayConfiguration()).rejects.toThrow("URL")
		for (const input of [{ mode: "shell" }, { brightness: NaN }, { loop: false }, { expression: "invented" }])
			await expect(setDisplay(input)).rejects.toThrow()
		expect(fetcher).not.toHaveBeenCalled()
	})
	it("only transfers accessible saved media and preserves its actual NSFW flag", async () => {
		vi.mocked(getAsset).mockReturnValue(null)
		await expect(setDisplay({ mode: "media", asset_id: "missing" })).rejects.toThrow("accessible")
		vi.mocked(getAsset).mockReturnValue({ id: "saved", mimeType: "image/png", nsfw: true } as ReturnType<
			typeof getAsset
		>)
		await expect(setDisplay({ mode: "media", asset_id: "saved", nsfw: false })).rejects.toThrow(
			"Unknown display property",
		)
		await setDisplay({ mode: "media", asset_id: "saved" })
		const init = fetcher.mock.calls[0][1]!
		const h = init.headers as Record<string, string>
		expect(JSON.parse(Buffer.from(h["x-clara-display"], "base64").toString())).toMatchObject({
			nsfw: true,
			asset_id: "saved",
		})
		expect(h.authorization).toBe(`Bearer ${state.token}`)
		expect(JSON.parse(Buffer.from(h["x-clara-display"], "base64").toString())).not.toHaveProperty("loop")
	})
	it("uses a message notification by default and keeps vibration off", async () => {
		await attention({ message: "Hello" })
		const body = JSON.parse(fetcher.mock.calls[0][1]!.body as string) as Record<string, unknown>
		expect(body).toMatchObject({ sound: true, vibrate: false })
		fetcher.mockClear()
		await attention({ message: "Hello", sound: false })
		expect(JSON.parse(fetcher.mock.calls[0][1]!.body as string)).toMatchObject({ sound: false })
	})
	it("validates speech controls before delivering attention, and Quiet never synthesizes", async () => {
		await expect(attention({ speak: "true" })).rejects.toThrow()
		expect(fetcher).not.toHaveBeenCalled()
		state.status.availability = "quiet"
		await attention({ message: "Hello", speak: true })
		expect(prepareSpeech).not.toHaveBeenCalled()
	})
	it.each([{ private: true }, { meta: JSON.stringify({ system: true }) }, { archived_at: "yesterday" }])(
		"cannot offer private or archived chats: %j",
		async (patch) => {
			state.session = { id: "private", ...patch }
			await expect(attention({ message: "Hello", chat_id: "private" })).rejects.toThrow("public")
			expect(fetcher).not.toHaveBeenCalled()
		},
	)
	it("requires its own token and current opaque link before launching a fixed chat URL", async () => {
		await expect(
			openDisplayChat(
				new Request("http://core/api/display/open", { method: "POST", body: '{"link_id":"approved"}' }),
			),
		).rejects.toMatchObject({ status: 401 })
		const request = (link: string) =>
			new Request("http://core/api/display/open", {
				method: "POST",
				headers: { authorization: `Bearer ${state.token}` },
				body: JSON.stringify({ link_id: link }),
			})
		await expect(openDisplayChat(request("other"))).rejects.toMatchObject({ status: 409 })
		expect(execFile).not.toHaveBeenCalled()
		expect(await openDisplayChat(request("approved"))).toEqual({ ok: true })
		expect(execFile).toHaveBeenCalledWith(
			"xdg-open",
			["http://127.0.0.1:3000/app/chat?session=public-chat"],
			expect.any(Object),
			expect.any(Function),
		)
		state.session = { id: "public-chat", meta: '{"system":true}' }
		await expect(openDisplayChat(request("approved"))).rejects.toMatchObject({ status: 404 })
	})
	it("streams audio once, waits for playback completion, and aborts the producer on completion", async () => {
		let stopped = false
		vi.mocked(speechAudio).mockImplementation(async function* (_input, signal) {
			signal?.addEventListener("abort", () => {
				stopped = true
			})
			yield await Promise.resolve(Buffer.from([0, 1, 2, 3]))
			return { device: "cpu", finish_reason: "stop" }
		})
		fetcher.mockImplementation(async (url, init) => {
			if (typeof url === "string" && url.endsWith("/audio")) {
				const reader = (init!.body as ReadableStream<Uint8Array>).getReader()
				expect((await reader.read()).value?.length).toBe(4)
				expect((await reader.read()).done).toBe(true)
			}
			return new Response(JSON.stringify(state.status))
		})
		expect(await playSpeechOnDisplay({ text: "Hi", mode: "custom", language: "English" })).toMatchObject({
			output: "phone",
			finish_reason: "stop",
		})
		expect(speechAudio).toHaveBeenCalledTimes(1)
		expect(stopped).toBe(true)
	})
})
