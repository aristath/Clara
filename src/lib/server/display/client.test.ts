import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
const state = vi.hoisted(() => ({
	token: "test-dedicated-token-that-is-long-enough",
	config: { url: "http://phone:8789", token: "test-dedicated-token-that-is-long-enough" },
	link: { link: "approved", id: "public-chat" },
	status: { online: true, mode: "face", availability: "available", audio_playing: false },
}))
vi.mock("node:fs/promises", async (original) => ({
	...(await original<typeof import("node:fs/promises")>()),
	readFile: vi.fn((path: string) =>
		Promise.resolve(JSON.stringify(path.endsWith("phone-display-link.json") ? state.link : state.config)),
	),
}))
vi.mock("node:fs", async (original) => {
	const actual = await original<typeof import("node:fs")>()
	return {
		...actual,
		existsSync: vi.fn((path: string) => (path === "/usr/bin/flatpak-spawn" ? false : actual.existsSync(path))),
		createReadStream: vi.fn(() => new ReadableStream()),
	}
})
vi.mock("node:child_process", async (original) => ({
	...(await original<typeof import("node:child_process")>()),
	execFile: vi.fn(
		(_cmd: string, _args: string[], _opts: object, cb: (err: null, out: string, stderr: string) => void) =>
			cb(null, "", ""),
	),
}))
vi.mock("../integrations/tts", () => ({
	prepareSpeech: vi.fn((x: unknown) => Promise.resolve(x)),
	speechAudio: vi.fn(),
}))
import { execFile } from "node:child_process"
import { saveAssetBuffer } from "../chat/assets"
import { chatStore } from "../chat/file-store"
import { fixtureSession } from "../chat/file-test-support"
import { mkdirSync } from "node:fs"
import { SHARED_DIR } from "../core/paths"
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
let sessionSequence = 0
beforeEach(() => {
	vi.stubGlobal("fetch", fetcher)
	fetcher.mockImplementation(() => Promise.resolve(new Response(JSON.stringify(state.status))))
	state.config = { url: "http://phone:8789", token: state.token }
	state.link = { link: "approved", id: `display-public-${sessionSequence++}` }
	mkdirSync(SHARED_DIR, { recursive: true })
	fixtureSession(chatStore(), state.link.id)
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
	it("only transfers accessible saved media", async () => {
		await expect(setDisplay({ mode: "media", asset_id: "missing" })).rejects.toThrow("accessible")
		await saveAssetBuffer(Buffer.from([1, 2, 3]), {
			id: "saved",
			filename: "saved.png",
			mimeType: "image/png",
		})
		await expect(setDisplay({ mode: "media", asset_id: "saved", unexpected: true })).rejects.toThrow(
			"Unknown display property",
		)
		await setDisplay({ mode: "media", asset_id: "saved" })
		const init = fetcher.mock.calls[0][1]!
		const h = init.headers as Record<string, string>
		expect(JSON.parse(Buffer.from(h["x-clara-display"], "base64").toString())).toMatchObject({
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
			const id = `display-inaccessible-${sessionSequence++}`
			fixtureSession(chatStore(), id)
			chatStore().update(id, (chat) => {
				if ("private" in patch) chat.metadata.meta.privacy = { private: true }
				if ("meta" in patch) chat.metadata.meta.system = true
				if ("archived_at" in patch) chat.metadata.archived_at = Date.now()
			})
			await expect(attention({ message: "Hello", chat_id: id })).rejects.toThrow("public")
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
			[`http://127.0.0.1:3000/app/chat?session=${state.link.id}`],
			expect.any(Object),
			expect.any(Function),
		)
		chatStore().update(state.link.id, (chat) => {
			chat.metadata.meta.system = true
		})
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
