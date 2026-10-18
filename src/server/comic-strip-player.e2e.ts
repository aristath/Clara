import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext, type Page, type FrameLocator } from "playwright-core"
import type { ServerType } from "@hono/node-server"
import type { Asset } from "@clara/shared"

let root: string, server: ServerType, baseURL: string, browser: Browser, context: BrowserContext, page: Page
let story: Asset, timed: Asset, broken: Asset, invalid: Asset, ending: Asset
let realStory: Asset
const realSampleDir = process.env.CLARA_COMIC_REAL_SAMPLE_DIR
let player: FrameLocator
const errors: string[] = []
function wav(seconds: number) {
	const bytes = Buffer.alloc(44 + 96000 * seconds)
	bytes.write("RIFF")
	bytes.writeUInt32LE(bytes.length - 8, 4)
	bytes.write("WAVEfmt ", 8)
	bytes.writeUInt32LE(16, 16)
	bytes.writeUInt16LE(1, 20)
	bytes.writeUInt16LE(1, 22)
	bytes.writeUInt32LE(48000, 24)
	bytes.writeUInt32LE(96000, 28)
	bytes.writeUInt16LE(2, 32)
	bytes.writeUInt16LE(16, 34)
	bytes.write("data", 36)
	bytes.writeUInt32LE(bytes.length - 44, 40)
	for (let i = 44; i < bytes.length; i += 2) bytes.writeInt16LE(Math.round(Math.sin(i / 24) * 1000), i)
	return bytes
}
beforeAll(async () => {
	root = mkdtempSync(join(tmpdir(), "clara-comic-player-"))
	vi.resetModules()
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: root,
		SHARED_DIR: join(root, "shared"),
		USERS_DIR: join(root, "users"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_PLAYBOOK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
		PLAYBOOKS_DIR: root + "/playbooks",
	}))
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { saveAssetBuffer } = await import("$lib/server/chat/assets")
	const clip = join(root, "clip.mp4"),
		image = join(root, "garden.png")
	execFileSync(
		"ffmpeg",
		[
			"-y",
			"-loglevel",
			"error",
			"-f",
			"lavfi",
			"-i",
			"testsrc2=s=320x190:r=24:d=1",
			"-f",
			"lavfi",
			"-i",
			"sine=frequency=220:duration=1",
			"-c:v",
			"libx264",
			"-pix_fmt",
			"yuv420p",
			"-c:a",
			"aac",
			"-movflags",
			"+faststart",
			"-shortest",
			clip,
		],
		{ timeout: 15000 },
	)
	execFileSync(
		"ffmpeg",
		["-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=teal:s=1024x608", "-frames:v", "1", image],
		{ timeout: 15000 },
	)
	await runWithUserContext("user-1", async () => {
		const photo = await saveAssetBuffer(readFileSync(image), {
			filename: "garden.png",
			mimeType: "image/png",
			source: "tool",
		})
		const short = await saveAssetBuffer(wav(2), {
			filename: "narration-short.wav",
			mimeType: "audio/wav",
			source: "tool",
		})
		const long = await saveAssetBuffer(wav(4), {
			filename: "narration-long.wav",
			mimeType: "audio/wav",
			source: "tool",
		})
		const video = await saveAssetBuffer(readFileSync(clip), {
			filename: "animation.mp4",
			mimeType: "video/mp4",
			source: "tool",
		})
		async function save(filename: string, scenes: unknown[], version = 1) {
			return saveAssetBuffer(
				Buffer.from(
					JSON.stringify({
						schema: "clara.comic-strip",
						version,
						id: "story",
						title: "A quiet afternoon",
						scenes,
					}),
				),
				{ filename, mimeType: "application/vnd.clara.comic-strip+json", source: "tool" },
			)
		}
		story = await save("mixed-story.json", [
			{
				id: "narrated-picture",
				type: "picture",
				asset_id: photo.id,
				narration_asset_id: short.id,
				caption: "The garden was quiet.",
				duration_seconds: 2,
				advance: "media_end",
			},
			{
				id: "narrated-animation",
				type: "animation",
				asset_id: video.id,
				narration_asset_id: long.id,
				caption: "A butterfly passed the glass.",
				duration_seconds: 4,
				advance: "media_end",
				include_audio: true,
			},
			{
				id: "manual-picture",
				type: "picture",
				asset_id: photo.id,
				caption: "<script>window.captionExecuted=true</script>",
				advance: "manual",
			},
		])
		timed = await save("timed-story.json", [
			{ id: "timed-picture", type: "picture", asset_id: photo.id, duration_seconds: 2, advance: "duration" },
			{
				id: "silent-animation",
				type: "animation",
				asset_id: video.id,
				include_audio: false,
				advance: "media_end",
			},
			{ id: "manual-picture", type: "picture", asset_id: photo.id, advance: "manual" },
		])
		broken = await save("missing-media.json", [
			{ id: "missing", type: "picture", asset_id: "missing-image", advance: "manual" },
			{ id: "recovered", type: "picture", asset_id: photo.id, advance: "manual" },
		])
		invalid = await save("invalid-story.json", [], 99)
		ending = await save("video-ending.json", [
			{ id: "last-video", type: "animation", asset_id: video.id, include_audio: true, advance: "media_end" },
		])
		if (realSampleDir) {
			const source = JSON.parse(readFileSync(join(realSampleDir, "comic-strip.json"), "utf8")) as {
				scenes: { duration_seconds: number; caption: string }[]
			}
			const picture = await saveAssetBuffer(readFileSync(join(realSampleDir, "scene-1-visual.png")), {
				filename: "clara-picture.png",
				mimeType: "image/png",
				source: "tool",
			})
			const narration = await saveAssetBuffer(readFileSync(join(realSampleDir, "scene-1-narration.wav")), {
				filename: "clara-narration.wav",
				mimeType: "audio/wav",
				source: "tool",
			})
			const animation = await saveAssetBuffer(readFileSync(join(realSampleDir, "scene-2-visual.mp4")), {
				filename: "clara-animation.mp4",
				mimeType: "video/mp4",
				source: "tool",
			})
			realStory = await save("clara-real-story.json", [
				{
					id: "clara-picture",
					type: "picture",
					asset_id: picture.id,
					narration_asset_id: narration.id,
					caption: source.scenes[0].caption,
					duration_seconds: source.scenes[0].duration_seconds,
					advance: "media_end",
				},
				{
					id: "clara-animation",
					type: "animation",
					asset_id: animation.id,
					narration_asset_id: narration.id,
					caption: source.scenes[1].caption,
					duration_seconds: source.scenes[0].duration_seconds,
					advance: "media_end",
					include_audio: true,
				},
				{
					id: "clara-ending",
					type: "picture",
					asset_id: picture.id,
					caption: "The afternoon lingered.",
					advance: "manual",
				},
			])
		}
	})
	await runWithUserContext("other", () =>
		saveAssetBuffer(Buffer.from("private"), {
			filename: "private.txt",
			mimeType: "text/plain",
			source: "tool",
		}),
	)
	const { createApp } = await import("./app")
	const { serve } = await import("./test-server")
	const app = createApp()
	const port = await new Promise<number>((resolve) => {
		server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
	})
	baseURL = `http://127.0.0.1:${port}`
	// Media clocks must not depend on the workstation audio server.
	browser = await chromium.launch({ headless: true, args: ["--disable-audio-output"] })
	context = await browser.newContext({ baseURL, viewport: { width: 1280, height: 1000 } })
	expect((await context.request.post("/api/auth/login", { data: { userId: "user-1", pin: "0000" } })).ok()).toBe(true)
	page = await context.newPage()
	page.setDefaultTimeout(15000)
	page.on("pageerror", (error) => errors.push(error.message))
}, 120000)
afterAll(async () => {
	const { stopChatMessageQueue } = await import("$lib/server/chat/message-queue")
	stopChatMessageQueue()
	await context?.close()
	await browser?.close()
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	if (root) rmSync(root, { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/paths")
})
beforeEach(() => {
	errors.length = 0
})
async function open(asset: Asset) {
	await page.goto(`${baseURL}/app/comic-strip?asset=${encodeURIComponent(asset.id)}`)
	player = page.frameLocator(".comic-strip-frame")
	await player.locator("main").waitFor()
}
async function scene(id: string) {
	await expect.poll(() => player.locator("#stage").getAttribute("data-scene-id"), { timeout: 15000 }).toBe(id)
}
async function ready() {
	await expect
		.poll(() => player.locator("main").getAttribute("data-playback-state"), { timeout: 15000 })
		.toBe("ready")
}
async function start() {
	await player.getByRole("button", { name: "Play story", exact: true }).click()
}

describe("Monogatari comic player on the local workstation", () => {
	it.skipIf(!realSampleDir)(
		"plays previously generated Clara picture, Higgs narration and H3 animation without inference",
		async () => {
			await open(realStory)
			await ready()
			expect(await player.locator("img").evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(1024)
			await page.screenshot({ path: "/tmp/clara-comic-player-real-desktop.png", fullPage: true })
			await start()
			await scene("clara-animation")
			expect(await player.locator("video").evaluate((video: HTMLVideoElement) => video.muted)).toBe(false)
			await scene("clara-ending")
			await page.setViewportSize({ width: 390, height: 844 })
			await page.screenshot({ path: "/tmp/clara-comic-player-real-mobile.png", fullPage: true })
			expect(errors).toEqual([])
			await page.setViewportSize({ width: 1280, height: 1000 })
		},
	)
	it("plays a mixed strip, holds the final video frame for longer narration, and waits for manual advance", async () => {
		await open(story)
		await ready()
		await scene("narrated-picture")
		expect(
			await player
				.locator("audio")
				.evaluate((audio: HTMLAudioElement) => audio.paused && audio.currentTime === 0),
		).toBe(true)
		const engine = await player.locator("main").evaluate(() => {
			const runtime = (window as unknown as { monogatari: { actions(): { id: string }[] } }).monogatari
			return runtime.actions().map((action) => action.id)
		})
		expect(engine).toContain("ClaraScene")
		await start()
		await scene("narrated-animation")
		await expect
			.poll(() => player.locator("video").evaluate((video: HTMLVideoElement) => video.ended), { timeout: 3000 })
			.toBe(true)
		expect(await player.locator("audio").evaluate((audio: HTMLAudioElement) => audio.ended)).toBe(false)
		expect(
			await player.locator("video").evaluate((video: HTMLVideoElement) => ({
				muted: video.muted,
				width: video.videoWidth,
				time: video.currentTime,
			})),
		).toMatchObject({ muted: false, width: 320, time: 1 })
		expect(await player.locator("#stage").getAttribute("data-scene-id")).toBe("narrated-animation")
		await page.screenshot({ path: "/tmp/clara-comic-player-desktop.png", fullPage: true })
		await scene("manual-picture")
		await page.waitForTimeout(500)
		expect(await player.locator("#stage").getAttribute("data-scene-id")).toBe("manual-picture")
		expect(await player.locator("#caption").textContent()).toBe("<script>window.captionExecuted=true</script>")
		expect(
			await player
				.locator("main")
				.evaluate(() => (window as unknown as { captionExecuted?: boolean }).captionExecuted),
		).toBeUndefined()
		await player.getByRole("button", { name: "Next", exact: true }).click()
		await expect.poll(() => player.locator("main").getAttribute("data-playback-state")).toBe("complete")
		await player.getByRole("button", { name: "Replay story" }).click()
		await scene("narrated-picture")
		expect(errors).toEqual([])
	})
	it("pauses both tracks, survives buffering, mutes both, and cleans up when navigating", async () => {
		await open(story)
		await ready()
		await player.getByRole("button", { name: "Next", exact: true }).click()
		await scene("narrated-animation")
		await start()
		await expect
			.poll(() => player.locator("audio").evaluate((audio: HTMLAudioElement) => audio.currentTime))
			.toBeGreaterThan(0.1)
		await player.getByRole("button", { name: "Pause", exact: true }).click()
		const paused = await player.locator("audio").evaluate((audio: HTMLAudioElement) => audio.currentTime)
		expect(await player.locator("video").evaluate((video: HTMLVideoElement) => video.paused)).toBe(true)
		await page.waitForTimeout(500)
		expect(await player.locator("audio").evaluate((audio: HTMLAudioElement) => audio.currentTime)).toBeCloseTo(
			paused,
			1,
		)
		await player.getByRole("button", { name: "Resume", exact: true }).click()
		await player.getByRole("button", { name: "Mute", exact: true }).click()
		expect(await player.locator("audio").evaluate((audio: HTMLAudioElement) => audio.muted)).toBe(true)
		expect(await player.locator("video").evaluate((video: HTMLVideoElement) => video.muted)).toBe(true)
		// Exercise the browser's waiting/canplay path without replacing the media files or clock.
		await player.locator("video").evaluate((video: HTMLVideoElement) => {
			Object.defineProperty(video, "readyState", { configurable: true, get: () => 2 })
			video.dispatchEvent(new Event("waiting"))
		})
		const buffered = await player.locator("audio").evaluate((audio: HTMLAudioElement) => audio.currentTime)
		await page.waitForTimeout(300)
		expect(await player.locator("audio").evaluate((audio: HTMLAudioElement) => audio.currentTime)).toBeCloseTo(
			buffered,
			1,
		)
		await player.locator("video").evaluate((video: HTMLVideoElement) => {
			Reflect.deleteProperty(video, "readyState")
			video.dispatchEvent(new Event("canplay"))
		})
		await expect
			.poll(() => player.locator("audio").evaluate((audio: HTMLAudioElement) => audio.currentTime))
			.toBeGreaterThan(buffered + 0.1)
		await player.getByRole("button", { name: "Next", exact: true }).click()
		await scene("manual-picture")
		expect(await player.locator("audio, video").count()).toBe(0)
		expect(errors).toEqual([])
	})
	it("keeps timed pictures paused, honors silent animations, and remains usable on mobile", async () => {
		await page.setViewportSize({ width: 390, height: 844 })
		await open(timed)
		await ready()
		await start()
		await player.getByRole("button", { name: "Pause", exact: true }).click()
		await page.waitForTimeout(2100)
		expect(await player.locator("#stage").getAttribute("data-scene-id")).toBe("timed-picture")
		await player.getByRole("button", { name: "Resume", exact: true }).click()
		await scene("silent-animation")
		expect(await player.locator("video").evaluate((video: HTMLVideoElement) => video.muted)).toBe(true)
		await scene("manual-picture")
		expect(await player.locator("main").evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
			true,
		)
		await page.screenshot({ path: "/tmp/clara-comic-player-mobile.png", fullPage: true })
		expect(errors).toEqual([])
		await page.setViewportSize({ width: 1280, height: 1000 })
	})
	it("opens from the media library and stops playback when the preview closes", async () => {
		await page.goto(`${baseURL}/app/media`)
		await page.getByLabel("Search media").fill(story.filename)
		await page.getByLabel(`Preview ${story.filename}`, { exact: true }).click()
		player = page.frameLocator(".comic-strip-frame")
		await ready()
		await start()
		await page.getByRole("button", { name: "Close preview" }).click()
		await expect.poll(() => page.locator(".comic-strip-frame").count()).toBe(0)
		expect(errors).toEqual([])
	})
	it("keeps the final animation frame visible at the end and can replay", async () => {
		await open(ending)
		await ready()
		await start()
		await expect
			.poll(() => player.locator("main").getAttribute("data-playback-state"), { timeout: 5000 })
			.toBe("complete")
		expect(await player.locator("video").evaluate((video: HTMLVideoElement) => video.videoWidth)).toBe(320)
		expect(await player.locator("video").getAttribute("src")).toContain("/api/assets/")
		await player.getByRole("button", { name: "Replay story" }).click()
		await expect
			.poll(() => player.locator("video").evaluate((video: HTMLVideoElement) => !video.ended && !video.paused))
			.toBe(true)
		expect(errors).toEqual([])
	})
	it("shows recoverable missing-media errors and rejects unsupported manifests and cross-user assets", async () => {
		await open(broken)
		await player.getByRole("alert").waitFor({ state: "visible" })
		expect(await player.getByRole("alert").textContent()).toContain("image is missing")
		await player.getByRole("button", { name: "Next", exact: true }).click()
		await scene("recovered")
		await open(invalid)
		await player.getByRole("alert").waitFor({ state: "visible" })
		expect(await player.getByRole("alert").textContent()).toContain("not a supported Clara comic strip")
		const other = await browser.newContext({ baseURL })
		try {
			expect((await other.request.post("/api/auth/login", { data: { userId: "other", pin: "0000" } })).ok()).toBe(
				true,
			)
			expect((await other.request.get(story.url)).status()).toBe(404)
		} finally {
			await other.close()
		}
		expect(errors).toEqual([])
	})
})
