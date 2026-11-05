import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core"
import type { ServerType } from "@hono/node-server"
import type { Asset, MediaLibraryPage, MediaLibraryDetails } from "@clara/shared"

let root: string, server: ServerType, baseURL: string, browser: Browser, context: BrowserContext, page: Page
let photo: Asset, audio: Asset, video: Asset, documentAsset: Asset
const presetId = "breathing:calm-slow-breathing.wav"
const presetUrl = `/api/media/${encodeURIComponent(presetId)}`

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
	root = mkdtempSync(join(tmpdir(), "clara-media-"))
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
	const clip = join(root, "clip.mp4")
	execFileSync(
		"ffmpeg",
		[
			"-y",
			"-loglevel",
			"error",
			"-f",
			"lavfi",
			"-i",
			"color=c=teal:s=160x120:d=1",
			"-c:v",
			"libx264",
			"-pix_fmt",
			"yuv420p",
			clip,
		],
		{ timeout: 15000 },
	)
	await runWithUserContext("ari", async () => {
		photo = await saveAssetBuffer(
			Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
				"base64",
			),
			{ filename: "garden.png", mimeType: "image/png", source: "tool" },
		)
		audio = await saveAssetBuffer(wav(1), { filename: "speech.wav", mimeType: "audio/wav", source: "tool" })
		video = await saveAssetBuffer(readFileSync(clip), {
			filename: "clip.mp4",
			mimeType: "video/mp4",
			source: "tool",
		})
		const { mediaTools } = await import("$lib/server/tools/media")
		const report = join(root, "report.html")
		writeFileSync(report, "<script>window.mediaScriptExecuted=true</script>\nReport")
		const published = await mediaTools.find((tool) => tool.name === "save_media")!.execute({ path: report })
		if (typeof published === "string") throw new Error("Expected saved media metadata")
		documentAsset = published.data as unknown as Asset
		for (let i = 0; i < 202; i++)
			await saveAssetBuffer(Buffer.from("file"), {
				filename: `archive-${i}.txt`,
				mimeType: "text/plain",
				source: "tool",
			})
		await saveAssetBuffer(Buffer.from("file"), {
			filename: "uploaded.txt",
			mimeType: "text/plain",
			source: "upload",
		})
		const dir = join(root, "users", "ari", "breathing-presets")
		mkdirSync(dir, { recursive: true })
		writeFileSync(join(dir, "calm-slow-breathing.wav"), wav(15))
		writeFileSync(
			join(dir, "calm-slow-breathing.json"),
			JSON.stringify({
				version: 1,
				description: "calm slow breathing",
				key: "calm slow breathing",
				filename: "calm-slow-breathing.wav",
				cyclesRequested: 3,
				durationSeconds: 15,
				createdAt: new Date().toISOString(),
				modelRevision: "fixture",
				adapter: "fixture",
			}),
		)
	})
	await runWithUserContext("other", () =>
		saveAssetBuffer(Buffer.from("private"), { filename: "private.txt", mimeType: "text/plain", source: "tool" }),
	)
	const { createApp } = await import("./app")
	const { serve } = await import("./test-server")
	const app = createApp()
	const port = await new Promise<number>((resolve) => {
		server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
	})
	baseURL = `http://127.0.0.1:${port}`
	browser = await chromium.launch({ headless: true })
	context = await browser.newContext({ baseURL, viewport: { width: 1280, height: 900 } })
	expect((await context.request.post("/api/auth/login", { data: { userId: "ari", pin: "0000" } })).ok()).toBe(true)
	page = await context.newPage()
	page.setDefaultTimeout(10000)
	page.on("pageerror", (error) => console.error("MEDIA PAGE ERROR", error.message))
	page.on("console", (message) => {
		if (message.type() === "error") console.error("MEDIA CONSOLE", message.text())
	})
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

beforeEach(async () => {
	await page.goto(`${baseURL}/app/media`, { waitUntil: "domcontentloaded" })
	await page.getByLabel("Search media").waitFor({ state: "visible" })
})

async function search(name: string) {
	await page.getByLabel("Search media").fill(name)
	await page.getByLabel(`Preview ${name}`, { exact: true }).waitFor({ state: "visible" })
}

describe("media library", () => {
	it("waits for the current search before selecting a page", async () => {
		let release!: () => void
		const ready = new Promise<void>((resolve) => {
			release = resolve
		})
		await page.route("**/api/media?**", async (route) => {
			if (new URL(route.request().url()).searchParams.get("search") === photo.filename) await ready
			await route.continue()
		})
		const requested = page.waitForRequest(
			(request) =>
				new URL(request.url()).pathname === "/api/media" &&
				new URL(request.url()).searchParams.get("search") === photo.filename,
		)
		await page.getByLabel("Search media").fill(photo.filename)
		const selecting = page.getByLabel("Select this page", { exact: true }).check()
		try {
			await requested
			expect(
				await page
					.getByRole("status")
					.filter({ hasText: /\d+ selected/ })
					.count(),
			).toBe(0)
			release()
			await selecting
			await page.getByRole("status").filter({ hasText: "1 selected" }).waitFor()
		} finally {
			release()
			await selecting.catch(() => undefined)
			await page.unroute("**/api/media?**")
		}
	})
	it("keeps selected files across pages and clears them when changing filters", async () => {
		const firstPage = (await (
			await context.request.get("/api/media?search=archive-&limit=48")
		).json()) as MediaLibraryPage
		const secondPage = (await (
			await context.request.get("/api/media?search=archive-&limit=48&offset=48")
		).json()) as MediaLibraryPage
		await search(firstPage.items[0].filename)
		await page.getByLabel("Search media").fill("archive-")
		await page.getByLabel(`Select ${firstPage.items[0].filename}`, { exact: true }).check()
		await page.getByRole("button", { name: "2", exact: true }).click()
		await page.getByLabel(`Select ${secondPage.items[0].filename}`, { exact: true }).check()
		await page.getByRole("status").filter({ hasText: "2 selected" }).waitFor()
		await page.getByRole("button", { name: "Delete selected", exact: true }).click()
		const dialog = page.getByRole("dialog")
		expect(await dialog.textContent()).toContain(firstPage.items[0].filename)
		expect(await dialog.textContent()).toContain(secondPage.items[0].filename)
		await dialog.getByRole("button", { name: "Cancel", exact: true }).click()
		await page.getByLabel("Search media").fill("garden")
		await page.getByLabel(`Preview ${photo.filename}`, { exact: true }).waitFor()
		expect(await page.getByRole("button", { name: "Delete selected", exact: true }).count()).toBe(0)
	})
	it("bulk deletes selected images, keeps failures selected, and reconciles a lost deletion reply on retry", async () => {
		const files: Asset[] = []
		for (const name of ["first", "blocked", "uncertain"]) {
			const response = await context.request.post("/api/assets", {
				multipart: {
					file: {
						name: `bulk-${name}.png`,
						mimeType: "image/png",
						buffer: Buffer.from(
							"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
							"base64",
						),
					},
				},
			})
			expect(response.ok()).toBe(true)
			files.push((await response.json()) as Asset)
		}
		await page.setViewportSize({ width: 390, height: 900 })
		await search(files[0].filename)
		await page.getByLabel(`Select ${files[0].filename}`, { exact: true }).check()
		await page.getByLabel("Search media").fill("bulk-")
		await page.getByLabel(`Preview ${files[2].filename}`, { exact: true }).waitFor()
		expect(await page.getByRole("button", { name: "Delete selected", exact: true }).count()).toBe(0)
		await page.getByLabel("Select this page", { exact: true }).check()
		await page.getByRole("status").filter({ hasText: "3 selected" }).waitFor()
		await page.getByRole("button", { name: "Delete selected", exact: true }).click()
		await page.getByRole("dialog").waitFor({ state: "visible" })
		await page.screenshot({ path: "/tmp/clara-media-bulk-delete-mobile.png" })
		await page.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }).click()
		for (const file of files) expect((await context.request.get(file.url)).status()).toBe(200)
		let retry = false
		await page.route("**/api/media/*", async (route) => {
			if (route.request().method() !== "DELETE" || retry) return route.continue()
			if (route.request().url().endsWith(files[1].id))
				return route.fulfill({ status: 409, json: { error: "Image is in use" } })
			if (route.request().url().endsWith(files[2].id)) {
				const response = await route.fetch()
				expect(response.ok()).toBe(true)
				return route.fulfill({ status: 503, json: { error: "Deletion reply was lost" } })
			}
			return route.continue()
		})
		try {
			await page.getByRole("button", { name: "Delete selected", exact: true }).click()
			await page.getByRole("dialog").getByRole("button", { name: "Delete 3 files", exact: true }).click()
			await page.getByRole("alert").filter({ hasText: "Deleted 1 of 3 files." }).waitFor()
			await page.getByRole("status").filter({ hasText: "2 selected" }).waitFor()
			for (const [index, file] of files.entries())
				expect((await context.request.get(file.url)).status()).toBe(index === 1 ? 200 : 404)
			retry = true
			await page.getByRole("button", { name: "Delete selected", exact: true }).click()
			await page.getByRole("dialog").getByRole("button", { name: "Delete 2 files", exact: true }).click()
			await page.getByRole("status").filter({ hasText: "Deleted 2 files." }).waitFor()
			for (const file of files) expect((await context.request.get(file.url)).status()).toBe(404)
			expect((await context.request.get(photo.url)).status()).toBe(200)
		} finally {
			await page.unroute("**/api/media/*")
			await page.setViewportSize({ width: 1280, height: 900 })
		}
	})
	it("sends images and videos to the display once and reports completion after the transfer", async () => {
		for (const asset of [photo, video]) {
			let complete!: () => void
			const transferred = new Promise<void>((resolve) => {
				complete = resolve
			})
			const commands: unknown[] = []
			await page.route("**/api/display", async (route) => {
				commands.push(route.request().postDataJSON())
				await transferred
				await route.fulfill({ json: { online: true, mode: "media" } })
			})
			try {
				await page.setViewportSize({ width: asset === video ? 390 : 1280, height: 900 })
				await search(asset.filename)
				await page.getByLabel(`Preview ${asset.filename}`, { exact: true }).click()
				const dialog = page.getByRole("dialog")
				const button = dialog.getByRole("button", { name: "Show on display", exact: true })
				await button.click()
				await expect.poll(() => commands.length).toBe(1)
				await expect.poll(() => button.isDisabled()).toBe(true)
				expect(await dialog.getByRole("status").count()).toBe(0)
				expect(commands).toEqual([{ action: "display", mode: "media", asset_id: asset.id }])
				complete()
				await dialog.getByRole("status").getByText("Shown on display.", { exact: true }).waitFor()
				expect(await button.isEnabled()).toBe(true)
				await dialog.screenshot({
					path: `/tmp/clara-display-button-${asset === video ? "mobile" : "desktop"}.png`,
				})
				await dialog.getByRole("button", { name: "Close preview", exact: true }).click()
			} finally {
				complete()
				await page.unrouteAll({ behavior: "wait" })
				await page.setViewportSize({ width: 1280, height: 900 })
			}
		}
	})

	it("requires an NSFW reveal before sending, reports display errors, and allows a retry", async () => {
		expect((await context.request.patch(`/api/media/${photo.id}`, { data: { nsfw: true } })).ok()).toBe(true)
		let attempts = 0
		await page.route("**/api/display", async (route) => {
			attempts++
			await route.fulfill(
				attempts === 1
					? { status: 400, json: { error: "Display is offline" } }
					: { json: { online: true, mode: "media" } },
			)
		})
		try {
			await page.reload()
			await search(photo.filename)
			await page.getByLabel(`Preview ${photo.filename}`, { exact: true }).click()
			const dialog = page.getByRole("dialog")
			const button = dialog.getByRole("button", { name: "Show on display", exact: true })
			expect(await button.isDisabled()).toBe(true)
			expect(attempts).toBe(0)
			await dialog.getByRole("button", { name: "Reveal NSFW media", exact: true }).click()
			await button.click()
			await dialog.getByRole("alert").getByText("Display is offline", { exact: true }).waitFor()
			expect(await dialog.getByRole("status").count()).toBe(0)
			await button.click()
			await dialog.getByRole("status").getByText("Shown on display.", { exact: true }).waitFor()
			expect(attempts).toBe(2)
			await dialog.getByRole("button", { name: "Close preview", exact: true }).click()
			await page.getByLabel(`Preview ${photo.filename}`, { exact: true }).click()
			expect(await page.getByRole("button", { name: "Show on display", exact: true }).isDisabled()).toBe(true)
			expect(await page.getByRole("dialog").getByRole("status").count()).toBe(0)
			await page.getByRole("button", { name: "Close preview", exact: true }).click()
			await search(audio.filename)
			await page.getByLabel(`Preview ${audio.filename}`, { exact: true }).click()
			expect(await page.getByRole("button", { name: "Show on display", exact: true }).count()).toBe(0)
		} finally {
			await page.unroute("**/api/display")
			await context.request.patch(`/api/media/${photo.id}`, { data: { nsfw: false } })
		}
	})

	it("viewing and attaching stored images preserves the catalog and tool-output label", async () => {
		const { runWithUserContext } = await import("$lib/server/core/users")
		const { getAssetLocalPath, getAsset } = await import("$lib/server/chat/assets")
		const { imageTools } = await import("$lib/server/tools/images")
		const before = (await (await context.request.get("/api/media?limit=1")).json()) as MediaLibraryPage
		const original = runWithUserContext("ari", () => getAsset(photo.id))
		const path = runWithUserContext("ari", () => getAssetLocalPath(photo.id))
		const copy = join(root, "local-copy.png")
		writeFileSync(copy, readFileSync(path))
		for (const input of [path, copy, path]) {
			const result = await runWithUserContext("ari", () =>
				imageTools.find((tool) => tool.name === "view_image")!.execute({ path: input }),
			)
			expect(result).toMatchObject({ ok: true, attachments: [{ assetId: photo.id }] })
		}
		const attached = await runWithUserContext("ari", () =>
			imageTools
				.find((tool) => tool.name === "attach_image")!
				.execute({
					data_url: `data:image/png;base64,${readFileSync(path).toString("base64")}`,
					filename: "chat-only-label.png",
				}),
		)
		expect(attached).toMatchObject({
			ok: true,
			attachments: [{ assetId: photo.id, filename: "chat-only-label.png" }],
		})
		expect(runWithUserContext("ari", () => getAsset(photo.id))).toEqual(original)
		const after = (await (await context.request.get("/api/media?limit=1")).json()) as MediaLibraryPage
		expect(after.total).toBe(before.total)
		await page.reload()
		await search(photo.filename)
		await page.getByText("tool output", { exact: true }).waitFor({ state: "visible" })
	})

	it("lists all saved types beyond the old 100/200 limits, merges presets, and isolates users", async () => {
		const first = await context.request.get("/api/media?limit=48")
		const data = (await first.json()) as MediaLibraryPage
		expect(data.total).toBe(208)
		expect(data.items).toHaveLength(48)
		const second = (await (await context.request.get("/api/media?limit=200&offset=48")).json()) as MediaLibraryPage
		expect(second.items).toHaveLength(160)
		expect(new Set([...data.items, ...second.items].map((item) => item.id)).size).toBe(208)
		expect(data.items.some((item) => item.filename === "private.txt")).toBe(false)
		const generated = (await (
			await context.request.get("/api/media?source=generated&limit=200")
		).json()) as MediaLibraryPage
		expect(generated.total).toBe(207)
		expect(generated.items.some((item) => item.id === presetId)).toBe(true)
		expect((await context.request.get("/api/media?kind=invalid")).status()).toBe(400)
		expect((await context.request.get("/api/media?offset=nope")).status()).toBe(400)
		await page.goto(`${baseURL}/app/artifacts`)
		await page.getByLabel("Search media").waitFor()
		expect(new URL(page.url()).pathname).toBe("/app/media")
		await page.screenshot({ path: "/tmp/clara-media-library-desktop.png", fullPage: true })
		expect(await page.locator(".artifact-card").count()).toBe(48)
		await search("garden.png")
		await page.getByLabel("Preview garden.png", { exact: true }).click()
		await page.locator('[role="dialog"] img').waitFor()
		expect(
			await page.locator('[role="dialog"] img').evaluate((element) => (element as HTMLImageElement).naturalWidth),
		).toBe(1)
		await page.getByRole("button", { name: "Close preview" }).click()
	})

	it("plays real audio/video previews, supports seeking and safely previews text", async () => {
		await search("speech.wav")
		await page.getByLabel("Preview speech.wav", { exact: true }).click()
		await page.locator("audio").waitFor()
		await page.waitForFunction(() => (document.querySelector("audio")?.readyState ?? 0) >= 1)
		expect(await page.locator("audio").evaluate((element) => (element as HTMLAudioElement).duration)).toBe(1)
		await page.getByRole("button", { name: "Close preview" }).click()
		await search("clip.mp4")
		await page.getByLabel("Preview clip.mp4", { exact: true }).click()
		await page.waitForFunction(() => (document.querySelector("video")?.readyState ?? 0) >= 1)
		expect(await page.locator("video").evaluate((element) => (element as HTMLVideoElement).videoWidth)).toBe(160)
		await page.getByRole("button", { name: "Close preview" }).click()
		await search("report.html")
		await page.getByLabel("Preview report.html", { exact: true }).click()
		await page.locator(".media-text-preview").waitFor()
		expect(await page.locator(".media-text-preview").textContent()).toContain("<script>")
		expect(
			await page.evaluate(() => (window as unknown as { mediaScriptExecuted?: boolean }).mediaScriptExecuted),
		).toBeUndefined()
		await page.getByRole("button", { name: "Close preview" }).click()
		const range = await context.request.get(video.url, { headers: { Range: "bytes=0-9" } })
		expect(range.status()).toBe(206)
		expect(range.headers()["content-range"]).toBe(`bytes 0-9/${video.sizeBytes}`)
		expect((await range.body()).length).toBe(10)
		expect((await context.request.get(audio.url, { headers: { Range: "bytes=999999999-" } })).status()).toBe(416)
		const suffix = await context.request.get(audio.url, { headers: { Range: "bytes=-5" } })
		expect(suffix.status()).toBe(206)
		expect((await suffix.body()).length).toBe(5)
	})

	it("renames persistently, preserves links, and only deletes after confirmation", async () => {
		const { getAssetDataUrl: warmImageCache } = await import("$lib/server/chat/assets")
		await warmImageCache(photo.id)
		await search("garden.png")
		await page.getByLabel("Edit details for garden.png", { exact: true }).click()
		await page.getByLabel("Filename", { exact: true }).fill("ΚΗΠΟΣ.png")
		await page.getByRole("button", { name: "Save details" }).click()
		await page.getByRole("dialog").waitFor({ state: "hidden" })
		await page.reload()
		await search("ΚΗΠΟΣ.png")
		expect((await context.request.get(photo.url)).status()).toBe(200)
		const lower = (await (
			await context.request.get(`/api/media?search=${encodeURIComponent("κηπος")}`)
		).json()) as MediaLibraryPage
		expect(lower.items[0].id).toBe(photo.id)
		await page.getByLabel("Delete ΚΗΠΟΣ.png", { exact: true }).click()
		await page.getByRole("button", { name: "Cancel", exact: true }).click()
		expect((await context.request.get(photo.url)).status()).toBe(200)
		await page.getByLabel("Delete ΚΗΠΟΣ.png", { exact: true }).click()
		await page.getByRole("button", { name: "Delete file", exact: true }).click()
		await page.getByRole("dialog").waitFor({ state: "hidden" })
		expect((await context.request.get(photo.url)).status()).toBe(404)
		const { getAssetPath, getAssetDataUrl } = await import("$lib/server/chat/assets")
		expect(getAssetPath(photo.id)).toBeNull()
		await expect(getAssetDataUrl(photo.id)).rejects.toMatchObject({ code: "ASSET_NOT_FOUND" })
		expect(
			(await context.request.patch(`/api/media/${audio.id}`, { data: { filename: "../escape" } })).status(),
		).toBe(400)
	})

	it("edits descriptions, people and arbitrary tags, preserves them on rename, and searches metadata", async () => {
		const uploaded = await context.request.post("/api/assets", {
			multipart: {
				file: { name: "metadata.txt", mimeType: "text/plain", buffer: Buffer.from("immutable bytes") },
			},
		})
		expect(uploaded.ok()).toBe(true)
		const asset = (await uploaded.json()) as Asset
		await page.reload()
		await search("metadata.txt")
		await page.getByLabel("Edit details for metadata.txt", { exact: true }).click()
		const description = "Two friends under an olive tree.\n<script>literal description</script>"
		await page.getByLabel("Description", { exact: true }).fill(description)
		const peopleInput = page.getByRole("combobox", { name: "People", exact: true })
		for (const name of ["Clara", "Aristath"]) {
			await peopleInput.fill(name)
			await peopleInput.press("Enter")
		}
		const tagsInput = page.getByRole("combobox", { name: "Tags", exact: true })
		for (const tag of ["identity-seed", "old-tag"]) {
			await tagsInput.fill(tag)
			await tagsInput.press("Enter")
		}
		await page.getByRole("button", { name: "Edit tag old-tag", exact: true }).click()
		expect(await tagsInput.inputValue()).toBe("old-tag")
		await tagsInput.fill("portrait")
		// Saving a draft tag should not require Enter or discard the edit.
		await page.getByRole("button", { name: "Save details", exact: true }).click()
		await page.getByRole("dialog").waitFor({ state: "hidden" })
		await page.reload()
		await page.getByLabel("Search media").fill("olive tree")
		await page.getByLabel("Preview metadata.txt", { exact: true }).click()
		expect(await page.getByRole("dialog").textContent()).toContain(description)
		expect(await page.getByRole("dialog").textContent()).toContain("Clara")
		expect(await page.getByRole("dialog").textContent()).toContain("identity-seed")
		expect(await page.locator('[role="dialog"] script').count()).toBe(0)
		await page.getByRole("button", { name: "Close preview" }).click()
		const url = `/api/media/${asset.id}`
		expect((await context.request.patch(url, { data: { filename: "renamed-meta.txt" } })).ok()).toBe(true)
		expect(await (await context.request.get(`${url}?meta=1`)).json()).toMatchObject({
			description,
			people: ["Clara", "Aristath"],
			tags: ["identity-seed", "portrait"],
			filename: "renamed-meta.txt",
		})
		for (const search of ["Aristath", "olive tree", "identity-seed"])
			expect(
				(
					(await (
						await context.request.get(`/api/media?search=${encodeURIComponent(search)}`)
					).json()) as MediaLibraryPage
				).items.some((item) => item.id === asset.id),
			).toBe(true)
		const filtered = (await (
			await context.request.get("/api/media?tags=IDENTITY-SEED&tags=portrait&people=CLARA&people=Aristath")
		).json()) as MediaLibraryPage
		expect(filtered.total).toBe(1)
		expect(filtered.items[0].id).toBe(asset.id)
		expect(
			((await (await context.request.get("/api/media?tags=identity&people=Clara")).json()) as MediaLibraryPage)
				.total,
		).toBe(0)
		expect((await context.request.get("/api/media?tags=")).status()).toBe(400)
		await page.getByLabel("Search media").fill("renamed-meta.txt")
		await page.getByLabel("Edit details for renamed-meta.txt", { exact: true }).click()
		for (const tag of ["identity-seed", "portrait"])
			await page.getByRole("button", { name: `Remove tag ${tag}`, exact: true }).click()
		await page.getByRole("button", { name: "Save details", exact: true }).click()
		await page.getByRole("dialog").waitFor({ state: "hidden" })
		expect(await (await context.request.get(`${url}?meta=1`)).json()).toMatchObject({
			tags: [],
			people: ["Clara", "Aristath"],
			description,
		})
		// Restore tags for the following partial-update and validation checks.
		await context.request.patch(url, { data: { tags: ["identity-seed", "portrait"] } })
		for (const body of [
			{ description: null },
			{ people: [42] },
			{ tags: "identity-seed" },
			{ description: "overwritten", tags: [42] },
			{ filename: "oops.txt", description: "overwritten", people: "Clara" },
			{},
		])
			expect((await context.request.patch(url, { data: body })).status()).toBe(400)
		expect(await (await context.request.get(`${url}?meta=1`)).json()).toMatchObject({
			description,
			people: ["Clara", "Aristath"],
			tags: ["identity-seed", "portrait"],
			filename: "renamed-meta.txt",
		})
		expect(await (await context.request.get(asset.url)).text()).toBe("immutable bytes")
		const other = await browser.newContext({ baseURL })
		try {
			await other.request.post("/api/auth/login", { data: { userId: "other", pin: "0000" } })
			expect((await other.request.patch(url, { data: { tags: ["stolen"] } })).status()).toBe(404)
		} finally {
			await other.close()
		}
		await context.request.patch(url, { data: { description: "", people: [], tags: [] } })
		expect(await (await context.request.get(`${url}?meta=1`)).json()).toMatchObject({
			description: "",
			people: [],
			tags: [],
		})
		await context.request.delete(url)
	})

	it("ranks keyword preferences separately from required tags and people through the API", async () => {
		const ids: string[] = []
		try {
			for (const [name, tags] of [
				["rank-best.txt", ["ranking-test", "calm", "three-quarters", "underwear"]],
				["rank-second.txt", ["ranking-test", "calm", "underwear"]],
				["rank-third.txt", ["ranking-test", "calm"]],
			] as const) {
				const upload = await context.request.post("/api/assets", {
					multipart: { file: { name, mimeType: "text/plain", buffer: Buffer.from(name) } },
				})
				const asset = (await upload.json()) as Asset
				ids.push(asset.id)
				expect(
					(await context.request.patch(`/api/media/${asset.id}`, { data: { tags, people: ["Clara"] } })).ok(),
				).toBe(true)
			}
			const query =
				"tags=ranking-test&people=Clara&keywords=CALM&keywords=calm&keywords=three-quarters&keywords=underwear"
			const page = (await (await context.request.get(`/api/media?${query}`)).json()) as MediaLibraryPage
			expect(page.total).toBe(3)
			expect(page.items.map((item) => [item.id, item.match_count])).toEqual(
				ids.map((id, index) => [id, 3 - index]),
			)
			expect(page.items[0].matched_keywords).toEqual(["calm", "three-quarters", "underwear"])
			expect(
				((await (await context.request.get(`/api/media?${query}&limit=1`)).json()) as MediaLibraryPage).items[0]
					.id,
			).toBe(ids[0])
			expect(
				((await (await context.request.get(`/api/media?${query}&offset=1&limit=1`)).json()) as MediaLibraryPage)
					.items[0].id,
			).toBe(ids[1])
			expect(
				(
					(await (
						await context.request.get("/api/media?tags=ranking-test&keywords=absent")
					).json()) as MediaLibraryPage
				).total,
			).toBe(0)
			expect((await context.request.get("/api/media?keywords=")).status()).toBe(400)
		} finally {
			for (const id of ids) await context.request.delete(`/api/media/${id}`)
		}
	})

	it("keeps breathing identity on rename and clears a deleted default", async () => {
		const rename = await context.request.patch(presetUrl, { data: { filename: "Quiet breathing.wav" } })
		expect(rename.ok()).toBe(true)
		expect(((await rename.json()) as Asset).id).toBe(presetId)
		const listed = (await (await context.request.get(`${presetUrl}?meta=1`)).json()) as Asset
		expect(listed).toMatchObject({ id: presetId, filename: "Quiet breathing.wav" })
		const { runWithUserContext } = await import("$lib/server/core/users")
		const { loadSettings, saveUserPreferences } = await import("$lib/server/core/settings")
		await runWithUserContext("ari", async () =>
			saveUserPreferences({ ...(await loadSettings()), defaultBreathingPreset: "calm-slow-breathing.wav" }),
		)
		expect((await context.request.delete(presetUrl)).status()).toBe(200)
		expect((await context.request.get(presetUrl)).status()).toBe(404)
		expect((await runWithUserContext("ari", loadSettings)).defaultBreathingPreset).toBe("")
		const media = (await (await context.request.get("/api/media?kind=audio")).json()) as { items: Asset[] }
		expect(media.items.some((item) => item.id === presetId)).toBe(false)
	})

	it("denies cross-user reads and mutations, and serves correct download names", async () => {
		const other = await browser.newContext({ baseURL })
		try {
			expect((await other.request.post("/api/auth/login", { data: { userId: "other", pin: "0000" } })).ok()).toBe(
				true,
			)
			for (const method of ["get", "delete"] as const)
				expect((await other.request[method](`/api/media/${audio.id}`)).status()).toBe(404)
			expect(
				(await other.request.patch(`/api/media/${audio.id}`, { data: { filename: "stolen.wav" } })).status(),
			).toBe(404)
			expect((await other.request.get(audio.url)).status()).toBe(404)
		} finally {
			await other.close()
		}
		const download = await context.request.get(`${documentAsset.url}?download=1`)
		expect(download.headers()["content-disposition"]).toContain("attachment; filename*=UTF-8''report.html")
		expect(download.headers()["cache-control"]).toBe("private, no-store")
		await page.setViewportSize({ width: 390, height: 844 })
		await search("speech.wav")
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
		await page.screenshot({ path: "/tmp/clara-media-library-mobile.png", fullPage: true })
	})

	it("uploads mixed file types in one selection and allows selecting the same files again", async () => {
		const files = [
			{
				name: "batch-photo.png",
				mimeType: "image/png",
				buffer: Buffer.from(
					"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
					"base64",
				),
			},
			{ name: "batch-speech.wav", mimeType: "audio/wav", buffer: wav(1) },
			{ name: "batch-notes.txt", mimeType: "text/plain", buffer: Buffer.from("Batch upload notes") },
		]
		await page.getByLabel("Search media").fill("no match")
		await page.getByLabel("Upload files", { exact: true }).setInputFiles(files)
		await page.getByRole("status").filter({ hasText: "Uploaded 3 files." }).waitFor()
		for (const file of files) await page.getByLabel(`Preview ${file.name}`, { exact: true }).waitFor()
		expect(await page.getByLabel("Search media").inputValue()).toBe("")
		const first = (await (
			await context.request.get("/api/media?source=uploaded&search=batch-")
		).json()) as MediaLibraryPage
		expect(first.items).toHaveLength(3)
		for (const item of first.items) {
			expect(item.source).toBe("upload")
			expect((await context.request.get(item.url)).status()).toBe(200)
		}
		const notes = first.items.find((item) => item.filename === "batch-notes.txt")!
		expect(await (await context.request.get(notes.url)).text()).toBe("Batch upload notes")
		await page.getByLabel("Upload files", { exact: true }).setInputFiles(files)
		await page.getByRole("status").filter({ hasText: "Uploaded 3 files." }).waitFor()
		const second = (await (
			await context.request.get("/api/media?source=uploaded&search=batch-")
		).json()) as MediaLibraryPage
		expect(second.items).toHaveLength(6)
		expect(new Set(second.items.map((item) => item.id)).size).toBe(6)
	})

	it("keeps successful uploads and continues after a failed file", async () => {
		await page.route("**/api/assets", async (route) => {
			if (
				route.request().method() === "POST" &&
				route.request().postData()?.includes('filename="batch-failed.txt"')
			)
				await route.fulfill({
					status: 503,
					contentType: "application/json",
					body: JSON.stringify({ error: "Simulated upload failure" }),
				})
			else await route.continue()
		})
		try {
			await page.getByLabel("Upload files", { exact: true }).setInputFiles([
				{ name: "batch-before.txt", mimeType: "text/plain", buffer: Buffer.from("before") },
				{ name: "batch-failed.txt", mimeType: "text/plain", buffer: Buffer.from("failed") },
				{ name: "batch-after.txt", mimeType: "text/plain", buffer: Buffer.from("after") },
			])
			await page.getByRole("alert").filter({ hasText: "Uploaded 2 of 3 files." }).waitFor()
			expect(await page.getByRole("alert").textContent()).toContain("batch-failed.txt")
			for (const name of ["batch-before.txt", "batch-after.txt"])
				await page.getByLabel(`Preview ${name}`, { exact: true }).waitFor()
			expect(await page.getByLabel("Preview batch-failed.txt", { exact: true }).count()).toBe(0)
		} finally {
			await page.unroute("**/api/assets")
		}
	})

	it("manages Clara's shared expressions while keeping private inputs and context hidden", async () => {
		const { runWithUserContext } = await import("$lib/server/core/users")
		const { saveAssetBuffer, deleteAsset, getAsset, getAssetPath } = await import("$lib/server/chat/assets")
		const bytes = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
			"base64",
		)
		const shared = await runWithUserContext("clara", () =>
			saveAssetBuffer(bytes, {
				filename: "Clara-expression.png",
				mimeType: "image/png",
				source: "tool",
				provenance: {
					tool: "generate_image",
					prompt: "Clara's identity. A quiet garden. Watercolour.",
					session_id: "PRIVATE_REFLECTION",
					job_id: "PRIVATE_JOB",
					parameters: {
						prompt: "A quiet garden.",
						private_thought: "PRIVATE_THOUGHT",
						adapters: [
							{
								id: "ink",
								name: "Recorded ink wash",
								filename: "ink.safetensors",
								strength: 0.8,
								private_thought: "PRIVATE_THOUGHT",
							},
						],
					},
				},
			}),
		)
		const privateInput = await runWithUserContext("clara", () =>
			saveAssetBuffer(bytes, {
				filename: "private-reference.png",
				mimeType: "image/png",
				source: "upload",
			}),
		)
		const other = await browser.newContext({ baseURL })
		try {
			const list = (await (
				await context.request.get("/api/media?search=Clara-expression")
			).json()) as MediaLibraryPage
			expect(list.items).toMatchObject([{ id: shared.id, origin: "clara-subconscious" }])
			const meta = (await (
				await context.request.get(`/api/media/${shared.id}?meta=1`)
			).json()) as MediaLibraryDetails
			expect(meta).toMatchObject({
				requestedPrompt: "A quiet garden.",
				generationPrompt: "Clara's identity. A quiet garden. Watercolour.",
				adapters: [{ id: "ink", name: "Recorded ink wash", filename: "ink.safetensors", strength: 0.8 }],
			})
			expect(JSON.stringify(meta)).not.toMatch(/PRIVATE_|session_id|job_id|private_thought/)
			expect((await context.request.get(shared.url)).status()).toBe(200)
			expect((await context.request.get(privateInput.url)).status()).toBe(404)
			expect(
				(
					await context.request.patch(`/api/media/${privateInput.id}`, { data: { filename: "private.png" } })
				).status(),
			).toBe(404)
			expect((await context.request.delete(`/api/media/${privateInput.id}`)).status()).toBe(404)
			expect((await other.request.post("/api/auth/login", { data: { userId: "other", pin: "0000" } })).ok()).toBe(
				true,
			)
			expect((await other.request.get(shared.url)).status()).toBe(404)
			expect((await other.request.get(`/api/media/${shared.id}?meta=1`)).status()).toBe(404)
			expect((await other.request.delete(`/api/media/${shared.id}`)).status()).toBe(404)

			await search(shared.filename)
			await page.getByText("Clara · subconscious", { exact: true }).waitFor()
			expect(await page.getByLabel(`Edit details for ${shared.filename}`, { exact: true }).count()).toBe(1)
			await page.getByLabel(`Preview ${shared.filename}`, { exact: true }).click()
			const dialog = page.getByRole("dialog")
			const classified = page.waitForResponse(
				(response) =>
					response.url().endsWith(`/api/media/${shared.id}`) && response.request().method() === "PATCH",
			)
			await dialog.getByRole("switch", { name: "NSFW", exact: true }).check()
			expect(((await (await classified).json()) as Asset).nsfw).toBe(true)
			expect(
				(
					(await (
						await context.request.get(`/api/media?nsfw=true&search=${shared.filename}`)
					).json()) as MediaLibraryPage
				).total,
			).toBe(1)
			expect(
				(
					(await (
						await context.request.get(`/api/media?nsfw=false&search=${shared.filename}`)
					).json()) as MediaLibraryPage
				).total,
			).toBe(0)
			expect((await other.request.patch(`/api/media/${shared.id}`, { data: { nsfw: false } })).status()).toBe(404)
			await dialog.getByText("Clara’s prompt", { exact: true }).waitFor()
			await dialog.getByText("A quiet garden.", { exact: true }).waitFor()
			await dialog.getByText("Recorded ink wash", { exact: true }).waitFor()
			await dialog.getByText("ink · Strength 0.8", { exact: true }).waitFor()
			await dialog.screenshot({ path: "/tmp/clara-media-adapter-details.png" })
			expect(await dialog.getByRole("button", { name: "Edit details", exact: true }).count()).toBe(1)
			expect(await dialog.getByRole("button", { name: "Delete", exact: true }).count()).toBe(1)
			await dialog.getByRole("button", { name: "Prompt sent to generator" }).click()
			await dialog.getByText("Clara's identity. A quiet garden. Watercolour.", { exact: true }).waitFor()
			await page.waitForFunction(
				() => document.querySelector<HTMLImageElement>('[role="dialog"] img')?.naturalWidth === 1,
			)
			await page.screenshot({ path: "/tmp/clara-shared-media-prompts.png", fullPage: true })
			await page.setViewportSize({ width: 360, height: 800 })
			expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
			await page.screenshot({ path: "/tmp/clara-shared-media-prompts-mobile.png", fullPage: true })
			await page.getByRole("button", { name: "Close preview" }).click()

			await page.getByLabel(`Edit details for ${shared.filename}`, { exact: true }).click()
			await page.getByLabel("Filename", { exact: true }).fill("Clara-managed.png")
			await page.getByLabel("Description", { exact: true }).fill("A garden worth keeping")
			await page.getByRole("button", { name: "Save details", exact: true }).click()
			await page.getByRole("dialog").waitFor({ state: "hidden" })
			expect(runWithUserContext("clara", () => getAsset(shared.id))).toMatchObject({
				filename: "Clara-managed.png",
				description: "A garden worth keeping",
				nsfw: true,
			})
			const path = runWithUserContext("clara", () => getAssetPath(shared.id))!
			const deleted = page.waitForResponse(
				(response) =>
					response.url().endsWith(`/api/media/${shared.id}`) && response.request().method() === "DELETE",
			)
			await search("Clara-managed.png")
			await page.getByLabel("Delete Clara-managed.png", { exact: true }).click()
			await page.getByRole("button", { name: "Delete file", exact: true }).click()
			expect((await deleted).ok()).toBe(true)
			expect((await context.request.get(shared.url)).status()).toBe(404)
			const { existsSync } = await import("node:fs")
			expect(existsSync(path)).toBe(false)
			expect(runWithUserContext("clara", () => getAsset(privateInput.id))).not.toBeNull()
		} finally {
			await other.close()
			await page.setViewportSize({ width: 1280, height: 900 })
			await runWithUserContext("clara", async () => {
				await deleteAsset(shared.id)
				await deleteAsset(privateInput.id)
			})
		}
	})
	it("uses the library dialogs from chat for image metadata, edits, video playback, and confirmed deletion", async () => {
		const { runWithUserContext } = await import("$lib/server/core/users")
		const { saveAssetBuffer } = await import("$lib/server/chat/assets")
		const { createChatSession, appendChatMessage } = await import("$lib/server/chat/sessions")
		const fixture = await runWithUserContext("ari", async () => {
			const asset = await saveAssetBuffer(
				Buffer.from(
					"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
					"base64",
				),
				{
					filename: "chat-gallery.png",
					mimeType: "image/png",
					source: "tool",
					provenance: {
						tool: "generate_image",
						prompt: "A garden in watercolour.",
						parameters: { prompt: "A garden." },
					},
				},
			)
			const chat = createChatSession("Media viewer fixture")
			appendChatMessage(chat.id, "assistant", {
				version: 2,
				parts: [
					{ type: "text", text: "Here is the gallery.\n\n" },
					{
						type: "image",
						assetId: asset.id,
						filename: asset.filename,
						mimeType: asset.mimeType,
						alt: "Gallery image",
					},
					{
						type: "video",
						assetId: video.id,
						filename: video.filename,
						mimeType: video.mimeType,
						alt: "Gallery video",
					},
					{ type: "text", text: `\n\n![Markdown gallery](${asset.url})` },
				],
			})
			return { asset, chat }
		})
		expect(
			(
				await context.request.patch(`/api/media/${fixture.asset.id}`, {
					data: { description: "Garden description", people: ["Clara"], tags: ["gallery"] },
				})
			).ok(),
		).toBe(true)
		await page.evaluate((id) => localStorage.setItem("clara.activeSessionId", id), fixture.chat.id)
		await page.goto(`${baseURL}/app/chat`)
		const chatUrl = page.url(),
			tabs = context.pages().length
		await page.getByRole("button", { name: "Preview chat-gallery.png", exact: true }).click()
		let dialog = page
			.getByRole("dialog")
			.filter({ has: page.getByRole("heading", { name: "chat-gallery.png", exact: true }) })
		await dialog.getByText("Garden description", { exact: true }).waitFor()
		await dialog.getByText("Clara", { exact: true }).waitFor()
		await dialog.getByText("gallery", { exact: true }).waitFor()
		await dialog.getByText("A garden.", { exact: true }).waitFor()
		await dialog.getByRole("button", { name: "Prompt sent to generator" }).click()
		await dialog.getByText("A garden in watercolour.", { exact: true }).waitFor()
		expect(await dialog.getByRole("link", { name: "Download", exact: true }).getAttribute("href")).toBe(
			`${fixture.asset.url}?download=1`,
		)
		await dialog.getByRole("img", { name: "chat-gallery.png", exact: true }).click()
		expect(await page.getByRole("group", { name: "Message actions", exact: true }).count()).toBe(0)
		expect(page.url()).toBe(chatUrl)
		expect(context.pages()).toHaveLength(tabs)
		await page.screenshot({ path: "/tmp/clara-chat-media-preview.png", fullPage: true })
		await page.setViewportSize({ width: 390, height: 844 })
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
		await page.screenshot({ path: "/tmp/clara-chat-media-preview-mobile.png", fullPage: true })
		await page.setViewportSize({ width: 1280, height: 900 })
		await dialog.getByRole("button", { name: "Edit details", exact: true }).click()
		await page.getByLabel("Filename", { exact: true }).fill("chat-gallery-renamed.png")
		await page.getByLabel("Description", { exact: true }).fill("Edited from chat")
		await page.getByRole("button", { name: "Save details", exact: true }).click()
		dialog = page
			.getByRole("dialog")
			.filter({ has: page.getByRole("heading", { name: "chat-gallery-renamed.png", exact: true }) })
		await dialog.getByText("Edited from chat", { exact: true }).waitFor()
		await page.getByRole("button", { name: "Close preview" }).click()
		await page.getByRole("button", { name: "Preview clip.mp4", exact: true }).click()
		const videoDialog = page.getByRole("dialog")
		await expect
			.poll(() => videoDialog.locator("video").evaluate((element: HTMLVideoElement) => element.readyState))
			.toBeGreaterThanOrEqual(1)
		expect(
			await videoDialog
				.locator("video")
				.evaluate((element: HTMLVideoElement) => ({ controls: element.controls, duration: element.duration })),
		).toEqual({ controls: true, duration: 1 })
		await page.getByRole("button", { name: "Close preview" }).click()
		await page.getByRole("button", { name: "Preview Markdown gallery", exact: true }).click()
		await page.getByRole("dialog").getByText("Edited from chat", { exact: true }).waitFor()
		await page.getByRole("dialog").getByRole("button", { name: "Delete", exact: true }).click()
		await page.getByRole("button", { name: "Cancel", exact: true }).click()
		expect((await context.request.get(fixture.asset.url)).ok()).toBe(true)
		await page.getByRole("dialog").getByRole("button", { name: "Delete", exact: true }).click()
		await page.getByRole("button", { name: "Delete file", exact: true }).click()
		await expect.poll(() => page.getByRole("dialog").count()).toBe(0)
		expect((await context.request.get(fixture.asset.url)).status()).toBe(404)
		expect(page.url()).toBe(chatUrl)
	})
})

it("edits NSFW classification in both modals and filters saved markers", async () => {
	const { runWithUserContext } = await import("$lib/server/core/users")
	const { saveAssetBuffer, deleteAsset } = await import("$lib/server/chat/assets")
	const asset = await runWithUserContext("ari", () =>
		saveAssetBuffer(
			Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l1sAAAAASUVORK5CYII=",
				"base64",
			),
			{ filename: "nsfw-control.png", mimeType: "image/png" },
		),
	)
	try {
		await page.reload()
		await search(asset.filename)
		await page.getByLabel(`Edit details for ${asset.filename}`, { exact: true }).click()
		await page.getByRole("switch", { name: "NSFW", exact: true }).check()
		await page.getByRole("button", { name: "Save details", exact: true }).click()
		await expect
			.poll(
				async () => ((await (await context.request.get(`/api/media/${asset.id}?meta=1`)).json()) as Asset).nsfw,
			)
			.toBe(true)
		await page.reload()
		await search(asset.filename)
		const thumbnail = page.getByLabel(`Preview ${asset.filename}`, { exact: true }).locator("img")
		expect(await thumbnail.evaluate((image) => getComputedStyle(image).filter)).toBe("blur(32px)")
		expect(await page.getByRole("button", { name: `Download ${asset.filename}`, exact: true }).isDisabled()).toBe(
			true,
		)
		await page.getByLabel(`Preview ${asset.filename}`, { exact: true }).click()
		const dialog = page.getByRole("dialog")
		await expect.poll(() => dialog.getByRole("switch", { name: "NSFW", exact: true }).isChecked()).toBe(true)
		expect(await dialog.getByRole("button", { name: "Download", exact: true }).isDisabled()).toBe(true)
		expect(await dialog.getByRole("link", { name: "Download", exact: true }).count()).toBe(0)
		expect(await dialog.locator("img").evaluate((image) => getComputedStyle(image).filter)).toBe("blur(32px)")
		await dialog.screenshot({ path: "/tmp/clara-nsfw-concealed.png" })
		await dialog.getByRole("button", { name: "Reveal NSFW media", exact: true }).click()
		expect(await dialog.locator("img").evaluate((image) => getComputedStyle(image).filter)).toBe("none")
		expect(await dialog.getByRole("link", { name: "Download", exact: true }).getAttribute("href")).toContain(
			"?download=1",
		)
		expect(await thumbnail.evaluate((image) => getComputedStyle(image).filter)).toBe("blur(32px)")
		await dialog.screenshot({ path: "/tmp/clara-nsfw-revealed.png" })
		await page.getByRole("button", { name: "Close preview", exact: true }).click()
		await page.getByLabel(`Preview ${asset.filename}`, { exact: true }).click()
		expect(await dialog.getByRole("button", { name: "Download", exact: true }).isDisabled()).toBe(true)
		await dialog.getByRole("button", { name: "Reveal NSFW media", exact: true }).waitFor()
		await dialog.screenshot({ path: "/tmp/clara-nsfw-modal.png" })
		const updated = page.waitForResponse(
			(response) => response.url().endsWith(`/api/media/${asset.id}`) && response.request().method() === "PATCH",
		)
		await dialog.getByRole("switch", { name: "NSFW", exact: true }).uncheck()
		expect(((await (await updated).json()) as Asset).nsfw).toBe(false)
		await page.getByRole("button", { name: "Close preview", exact: true }).click()
		await page.getByRole("combobox", { name: "NSFW filter", exact: true }).click()
		await page.getByRole("option", { name: "NSFW", exact: true }).click()
		await expect.poll(() => page.getByLabel(`Preview ${asset.filename}`, { exact: true }).count()).toBe(0)
		await page.getByRole("combobox", { name: "NSFW filter", exact: true }).click()
		await page.getByRole("option", { name: "Non-NSFW", exact: true }).click()
		await page.getByLabel(`Preview ${asset.filename}`, { exact: true }).waitFor()
	} finally {
		await runWithUserContext("ari", () => deleteAsset(asset.id))
	}
})

it("requires a fresh reveal before loading or downloading an NSFW video", async () => {
	expect((await context.request.patch(`/api/media/${video.id}`, { data: { nsfw: true } })).ok()).toBe(true)
	try {
		await page.reload()
		await search(video.filename)
		expect(await page.getByRole("button", { name: `Download ${video.filename}`, exact: true }).isDisabled()).toBe(
			true,
		)
		await page.getByLabel(`Preview ${video.filename}`, { exact: true }).click()
		const dialog = page.getByRole("dialog")
		expect(await dialog.locator("video").count()).toBe(0)
		expect(await dialog.getByRole("button", { name: "Download", exact: true }).isDisabled()).toBe(true)
		await dialog.getByRole("button", { name: "Reveal NSFW media", exact: true }).click()
		await dialog.locator("video").waitFor()
		expect(await dialog.getByRole("link", { name: "Download", exact: true }).getAttribute("href")).toContain(
			"?download=1",
		)
		await page.getByRole("button", { name: "Close preview", exact: true }).click()
		await page.getByLabel(`Preview ${video.filename}`, { exact: true }).click()
		expect(await dialog.locator("video").count()).toBe(0)
		expect(await dialog.getByRole("button", { name: "Download", exact: true }).isDisabled()).toBe(true)
		await page.getByRole("button", { name: "Close preview", exact: true }).click()
	} finally {
		await context.request.patch(`/api/media/${video.id}`, { data: { nsfw: false } })
	}
})
