import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core"
import type { ServerType } from "@hono/node-server"
import type { SoundCatalog, SoundPreview } from "@clara/shared"

vi.mock("$lib/server/integrations/breathing", async (original) => ({
	...(await original<typeof import("$lib/server/integrations/breathing")>()),
	configureDefaultBreathing: vi.fn().mockResolvedValue(undefined),
	refreshDefaultSoundBreathing: vi.fn().mockResolvedValue(undefined),
}))
vi.mock("$lib/server/integrations/sound-renderer", async (original) => ({
	...(await original<typeof import("$lib/server/integrations/sound-renderer")>()),
	playSoundSequence: vi.fn().mockResolvedValue({ durationSeconds: 1, steps: [] }),
}))

let root: string, server: ServerType, baseURL: string, browser: Browser, context: BrowserContext, page: Page
const pageErrors: string[] = []
beforeAll(async () => {
	root = mkdtempSync(join(tmpdir(), "clara-sounds-e2e-"))
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: root,
		SHARED_DIR: join(root, "shared"),
		USERS_DIR: join(root, "users"),
		PLAYBOOKS_DIR: join(root, "playbooks"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_PLAYBOOK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
	}))
	const { saveProfiles } = await import("$lib/server/core/users")
	await saveProfiles([
		{ id: "user-1", label: "User 1" },
		{ id: "other", label: "Other" },
	])
	const { createApp } = await import("./app")
	const { serve } = await import("./test-server")
	const app = createApp()
	const port = await new Promise<number>((resolve) => {
		server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
	})
	baseURL = `http://127.0.0.1:${port}`
	browser = await chromium.launch({ headless: true })
	context = await browser.newContext({ baseURL, viewport: { width: 1380, height: 1000 } })
	expect((await context.request.post("/api/auth/login", { data: { userId: "user-1", pin: "0000" } })).ok()).toBe(true)
	page = await context.newPage()
	page.setDefaultTimeout(15000)
	page.on("pageerror", (error) => pageErrors.push(error.message))
})
afterAll(async () => {
	await context?.close()
	await browser?.close()
	const { stopChatMessageQueue } = await import("$lib/server/chat/message-queue")
	stopChatMessageQueue()
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	if (root) rmSync(root, { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/paths")
})

it("labels whole recordings, previews unsaved presets, persists names, and exposes the same inline vocabulary", async () => {
	await page.goto(`${baseURL}/app/settings`)
	await page.getByRole("tab", { name: "Sound library", exact: true }).click()
	await page.getByLabel("Search recordings", { exact: true }).fill("v1-laugh-short-01")
	await page.getByRole("button", { name: /v1-laugh-short-01/ }).click()
	await page.getByLabel("Callable name", { exact: true }).fill("chuckle")
	await page.getByLabel("Sound description", { exact: true }).fill("A brief, gentle laugh")
	await page.getByLabel("Available to Clara", { exact: true }).first().check()
	await page.getByRole("button", { name: "Save sound library", exact: true }).click()
	await page.getByRole("status").filter({ hasText: "Sound library saved" }).waitFor()
	await page.getByRole("tab", { name: "Presets", exact: true }).click()
	await page.getByRole("button", { name: "New preset", exact: true }).click()
	await page.getByLabel("Preset name", { exact: true }).fill("laughing-pause")
	await page.getByLabel("Preset description", { exact: true }).fill("Two gentle laughs with a pause")
	const search = page.getByRole("textbox", { name: "Search sounds and presets", exact: true })
	await search.fill("v1-laugh-short-01")
	await page.getByRole("option", { name: /chuckle/ }).click()
	await page.getByRole("button", { name: "Insert 1s pause", exact: true }).click()
	await search.fill("gentle")
	await search.press("Enter")
	await search.fill("pause-500ms")
	await search.press("Enter")
	const previewResponse = page.waitForResponse(
		(response) => response.url().endsWith("/api/audio/sounds/preview") && response.request().method() === "POST",
	)
	await page.getByRole("button", { name: "Play preset", exact: true }).click()
	const response = await previewResponse
	expect(response.ok(), await response.text()).toBe(true)
	const preview = (await response.json()) as SoundPreview
	expect(preview.steps.map((step) => step.type)).toEqual(["sound", "pause", "sound", "pause"])
	expect(preview.steps[1].endSeconds - preview.steps[1].startSeconds).toBeCloseTo(1, 8)
	await page.getByLabel("Repeat preview", { exact: true }).check()
	expect(
		await page.getByLabel("Sound preview", { exact: true }).evaluate((node: HTMLAudioElement) => node.loop),
	).toBe(false)
	const nextCycle = page.waitForResponse(
		(response) => response.url().endsWith("/api/audio/sounds/preview") && response.request().method() === "POST",
	)
	await page.getByLabel("Sound preview", { exact: true }).evaluate((node) => node.dispatchEvent(new Event("ended")))
	expect((await nextCycle).ok()).toBe(true)
	await page.getByRole("button", { name: "Stop preview", exact: true }).click()
	const beforeSave = (await (await context.request.get("/api/audio/sounds")).json()) as SoundCatalog
	expect(beforeSave.presets).toHaveLength(0)
	await page.getByLabel("Available to Clara", { exact: true }).last().check()
	await page.getByRole("button", { name: "Save sound library", exact: true }).click()
	await expect
		.poll(
			async () =>
				((await (await context.request.get("/api/audio/sounds")).json()) as SoundCatalog).presets.length,
		)
		.toBe(1)
	await page.reload()
	await page.getByRole("tab", { name: "Sound library", exact: true }).click()
	await page.getByRole("tab", { name: "Presets", exact: true }).click()
	expect(
		await page
			.getByRole("list", { name: "Sequence steps", exact: true })
			.getByRole("listitem")
			.evaluateAll((items) => items.map((item) => item.getAttribute("data-token"))),
	).toEqual(["chuckle", "pause-1s", "chuckle", "pause-500ms"])
	await page.getByRole("button", { name: "Test on Clara's speakers", exact: true }).click()
	await page.getByText("Playback on Clara's speakers finished.", { exact: true }).waitFor()
	const { soundTools } = await import("$lib/server/tools/sounds")
	const { runWithUserContext } = await import("$lib/server/core/users")
	const listed = await runWithUserContext("user-1", () => soundTools[0].execute({}))
	expect(listed).toMatchObject({
		ok: true,
		data: { sounds: [{ name: "chuckle" }], presets: [{ name: "laughing-pause" }] },
	})
	const { validateRecipe } = await import("$lib/server/shortcodes/recipes")
	const { ShortcodeParser } = await import("$lib/server/shortcodes/parser")
	const { readFileSync } = await import("node:fs")
	const recipe = validateRecipe("sfx", JSON.parse(readFileSync("data/shortcodes/sfx.json", "utf8")))
	const invocations: string[] = [],
		visible: string[] = []
	const parser = new ShortcodeParser(
		[{ recipe, revision: "fixture" }],
		(text) => visible.push(text),
		(invocation) => invocations.push(invocation.content),
	)
	await parser.push("Hello <sfx>chuckle pause-1s laughing-pause</sfx> there.")
	await parser.finish()
	expect(invocations).toEqual(["chuckle pause-1s laughing-pause"])
	expect(visible.join("")).toBe("Hello  there.")
	expect(pageErrors).toEqual([])
	await page.setViewportSize({ width: 390, height: 844 })
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
	await page.screenshot({ path: "/tmp/clara-sound-library-mobile.png", fullPage: true })
	await page.setViewportSize({ width: 1380, height: 1000 })
	await page.screenshot({ path: "/tmp/clara-sound-library-desktop.png", fullPage: true })
})

it("authenticates audio routes, scopes labels, supports seeking, and rejects invalid preview before playback", async () => {
	expect((await fetch(`${baseURL}/api/audio/sounds`)).status).toBe(401)
	const original = (await (await context.request.get("/api/audio/sounds")).json()) as SoundCatalog
	const id = original.recordings[0].id
	const clip = await context.request.get(`/api/audio/sounds/recording?id=${encodeURIComponent(id)}`, {
		headers: { Range: "bytes=0-15" },
	})
	expect(clip.status()).toBe(206)
	expect((await clip.body()).length).toBe(16)
	expect((await context.request.get("/api/audio/sounds/recording?id=..%2F..%2Fsettings.json")).status()).toBe(404)
	const invalid = await context.request.post("/api/audio/sounds/preview", {
		data: { sequence: "chuckle nonexistent" },
	})
	expect(invalid.status()).toBe(400)
	expect(await invalid.text()).toContain("nonexistent")
	expect(
		(
			await context.request.post("/api/audio/sounds/playback", { data: { sequence: "chuckle nonexistent" } })
		).status(),
	).toBe(400)
	const other = await browser.newContext({ baseURL })
	try {
		await other.request.post("/api/auth/login", { data: { userId: "other", pin: "0000" } })
		const catalog = (await (await other.request.get("/api/audio/sounds")).json()) as SoundCatalog
		expect(catalog.presets).toEqual([])
		expect(catalog.recordings.every((item) => !item.enabled)).toBe(true)
	} finally {
		await other.close()
	}
})

it("finds nose recordings by substring, adds repeated tags, removes individual steps and supports keyboard selection", async () => {
	await page.goto(`${baseURL}/app/settings`)
	await page.getByRole("tab", { name: "Sound library", exact: true }).click()
	await page.getByRole("tab", { name: "Presets", exact: true }).click()
	await page.getByRole("button", { name: "New preset", exact: true }).click()
	const search = page.getByRole("textbox", { name: "Search sounds and presets", exact: true })
	const steps = page.getByRole("list", { name: "Sequence steps", exact: true }).getByRole("listitem")
	await search.fill("NOSE")
	const options = page.getByRole("listbox", { name: "Matching sounds and presets", exact: true }).getByRole("option")
	await options.first().waitFor()
	expect(await options.count()).toBeGreaterThan(1)
	expect((await options.allTextContents()).every((text) => text.toLowerCase().includes("nose"))).toBe(true)
	const name = await options.first().locator("p").first().innerText()
	await options.first().click()
	expect(await search.inputValue()).toBe("")
	await page.getByRole("button", { name: "Insert 1s pause", exact: true }).click()
	await search.fill(name)
	await search.press("ArrowDown")
	await search.press("Enter")
	expect(await steps.evaluateAll((items) => items.map((item) => item.getAttribute("data-token")))).toEqual([
		name,
		"pause-1s",
		name,
	])
	await page.getByRole("button", { name: "Remove pause-1s at step 2", exact: true }).click()
	expect(await steps.count()).toBe(2)
	await search.fill("no-such-sound-xyz")
	await page.getByText("No matching sounds or presets.", { exact: true }).waitFor()
	await search.press("Enter")
	expect(await steps.count()).toBe(2)
	await search.press("Backspace")
	expect(await steps.count()).toBe(2)
	await search.fill("")
	await search.press("Backspace")
	expect(await steps.count()).toBe(1)
	await search.fill("laughing-pause")
	await page.getByRole("option", { name: /laughing-pause/ }).click()
	expect(await steps.last().getAttribute("data-token")).toBe("laughing-pause")
	await search.fill("new-preset")
	await page.getByText("No matching sounds or presets.", { exact: true }).waitFor()
	await search.press("Escape")
	await page.setViewportSize({ width: 390, height: 844 })
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
	const tagBounds = await steps.first().boundingBox()
	expect(tagBounds?.width).toBeGreaterThan(100)
	expect(tagBounds?.height).toBeLessThan(60)
	await page.screenshot({ path: "/tmp/clara-sound-tags-mobile.png", fullPage: true })
	await page.setViewportSize({ width: 1380, height: 1000 })
	await search.fill("nose")
	await options.first().waitFor()
	await page.screenshot({ path: "/tmp/clara-sound-tags-desktop.png", fullPage: true })
	expect(pageErrors).toEqual([])
})

it("builds, edits, previews and persists a oneOf preset as a single choice tag", async () => {
	await page.getByRole("button", { name: "New preset", exact: true }).click()
	await page.getByLabel("Preset name", { exact: true }).fill("random-laughter")
	await page.getByRole("button", { name: "Add random choice", exact: true }).click()
	const dialog = page.getByRole("dialog", { name: "Choose one of these sounds", exact: true })
	const search = dialog.getByLabel("Sounds or presets", { exact: true })
	const add = dialog.getByRole("button", { name: "Add oneOf", exact: true })
	expect(await add.isDisabled()).toBe(true)
	await search.fill("v1-laugh-short-01")
	await page.getByRole("option", { name: /chuckle/ }).click()
	expect(await add.isDisabled()).toBe(true)
	await search.fill("v1-laugh-short-02")
	await page.getByRole("option", { name: /v1-laugh-short-02/ }).click()
	await add.click()
	const steps = page.getByRole("list", { name: "Sequence steps", exact: true }).getByRole("listitem")
	expect(await steps.count()).toBe(1)
	expect(await steps.first().getAttribute("data-token")).toBe("oneOf(chuckle,v1-laugh-short-02)")
	await page.getByRole("button", { name: "Edit oneOf at step 1", exact: true }).click()
	await search.fill("v1-laugh-short-03")
	await page.getByRole("option", { name: /v1-laugh-short-03/ }).click()
	await dialog.getByRole("button", { name: "Update oneOf", exact: true }).click()
	expect(await steps.count()).toBe(1)
	const token = "oneOf(chuckle,v1-laugh-short-02,v1-laugh-short-03)"
	expect(await steps.first().getAttribute("data-token")).toBe(token)
	const previewResponse = page.waitForResponse(
		(response) => response.url().endsWith("/api/audio/sounds/preview") && response.request().method() === "POST",
	)
	await page.getByRole("button", { name: "Play preset", exact: true }).click()
	const response = await previewResponse
	expect(response.ok(), await response.text()).toBe(true)
	const preview = (await response.json()) as SoundPreview
	expect(preview.steps).toHaveLength(1)
	expect(["chuckle", "v1-laugh-short-02", "v1-laugh-short-03"]).toContain(preview.steps[0].name)
	await page.getByRole("button", { name: "Stop preview", exact: true }).click()
	await page.getByLabel("Available to Clara", { exact: true }).last().check()
	await page.getByRole("button", { name: "Save sound library", exact: true }).click()
	await expect
		.poll(async () => {
			const saved = (await (await context.request.get("/api/audio/sounds")).json()) as SoundCatalog
			return saved.presets.find((preset) => preset.name === "random-laughter")?.sequence
		})
		.toBe(token)
	const savedChoice = (await (await context.request.get("/api/audio/sounds")).json()) as SoundCatalog
	expect(savedChoice.presets.find((item) => item.name === "random-laughter")?.enabled).toBe(true)
	expect(savedChoice.recordings.find((item) => item.name === "v1-laugh-short-02")?.enabled).toBe(false)
	await page.reload()
	await page.getByRole("tab", { name: "Sound library", exact: true }).click()
	await page.getByRole("tab", { name: "Presets", exact: true }).click()
	await page.getByRole("button", { name: "Edit preset random-laughter", exact: true }).click()
	expect(await steps.first().getAttribute("data-token")).toBe(token)
	await page.setViewportSize({ width: 390, height: 844 })
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
	await page.screenshot({ path: "/tmp/clara-oneof-mobile.png", fullPage: true })
	await page.setViewportSize({ width: 1380, height: 1000 })
	await page.getByRole("button", { name: "Edit oneOf at step 1", exact: true }).click()
	await expect.poll(() => dialog.evaluate((node) => getComputedStyle(node).opacity)).toBe("1")
	await page.screenshot({ path: "/tmp/clara-oneof-desktop.png", fullPage: true })
	expect(pageErrors).toEqual([])
})

it("plays unsaved composite presets beside the builder and from the list, even with unfinished drafts", async () => {
	await page.reload()
	await page.getByRole("tab", { name: "Sound library", exact: true }).click()
	await page.getByRole("tab", { name: "Presets", exact: true }).click()
	const original = (await (await context.request.get("/api/audio/sounds")).json()) as SoundCatalog
	await page.getByRole("button", { name: "New preset", exact: true }).click()
	const panel = page.getByRole("region", { name: "Preset preview", exact: true })
	expect(await panel.getByRole("button", { name: "Play preset", exact: true }).isDisabled()).toBe(true)
	await page.getByRole("button", { name: "New preset", exact: true }).click()
	await page.getByLabel("Preset name", { exact: true }).fill("composite-draft")
	const search = page.getByRole("textbox", { name: "Search sounds and presets", exact: true })
	for (const name of ["laughing-pause", "pause-250ms", "random-laughter"]) {
		await search.fill(name)
		await search.press("Enter")
	}
	let rendered = page.waitForResponse(
		(response) => response.url().endsWith("/api/audio/sounds/preview") && response.request().method() === "POST",
	)
	await panel.getByRole("button", { name: "Play preset", exact: true }).click()
	let response = await rendered
	expect(response.ok(), await response.text()).toBe(true)
	let preview = (await response.json()) as SoundPreview
	expect(preview.steps.map((step) => step.type)).toEqual(["sound", "pause", "sound", "pause", "pause", "sound"])
	const audio = panel.getByLabel("Sound preview", { exact: true })
	await expect.poll(() => audio.evaluate((node: HTMLAudioElement) => !node.paused && node.currentTime > 0)).toBe(true)
	await panel.getByRole("button", { name: "Stop preview", exact: true }).click()
	expect(await audio.evaluate((node: HTMLAudioElement) => node.paused)).toBe(true)
	await page.getByRole("button", { name: "Edit preset laughing-pause", exact: true }).click()
	await page.getByRole("button", { name: "Insert 1s pause", exact: true }).click()
	rendered = page.waitForResponse(
		(response) => response.url().endsWith("/api/audio/sounds/preview") && response.request().method() === "POST",
	)
	await page.getByRole("button", { name: "Play preset composite-draft", exact: true }).click()
	response = await rendered
	expect(response.ok(), await response.text()).toBe(true)
	preview = (await response.json()) as SoundPreview
	expect(preview.steps).toHaveLength(7)
	expect(preview.steps[4].endSeconds - preview.steps[4].startSeconds).toBeCloseTo(1, 8)
	expect(preview.steps[5].endSeconds - preview.steps[5].startSeconds).toBeCloseTo(0.25, 8)
	expect(await page.getByLabel("Preset name", { exact: true }).inputValue()).toBe("composite-draft")
	const playback = page.waitForRequest(
		(request) => request.url().endsWith("/api/audio/sounds/playback") && request.method() === "POST",
	)
	await panel.getByRole("button", { name: "Test on Clara's speakers", exact: true }).click()
	expect((await playback).postDataJSON()).toMatchObject({ sequence: "laughing-pause pause-250ms random-laughter" })
	await page.getByText("Playback on Clara's speakers finished.", { exact: true }).waitFor()
	expect(await (await context.request.get("/api/audio/sounds")).json()).toEqual(original)
	await page.getByRole("button", { name: "Remove random-laughter at step 3", exact: true }).click()
	expect(await panel.getByLabel("Sound preview", { exact: true }).count()).toBe(0)
	await panel.scrollIntoViewIfNeeded()
	await page.screenshot({ path: "/tmp/clara-preset-preview-desktop.png", fullPage: true })
	await page.setViewportSize({ width: 390, height: 844 })
	await panel.scrollIntoViewIfNeeded()
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
	await page.screenshot({ path: "/tmp/clara-preset-preview-mobile.png", fullPage: true })
	await page.setViewportSize({ width: 1380, height: 1000 })
	expect(pageErrors).toEqual([])
})

it("offers looping presets as default breathing and redraws browser cycles", async () => {
	await page.reload()
	await page.getByRole("tab", { name: "Sound library", exact: true }).click()
	await page.getByRole("tab", { name: "Presets", exact: true }).click()
	await page.getByRole("button", { name: "Edit preset random-laughter", exact: true }).click()
	await page.getByRole("combobox", { name: "Playback mode", exact: true }).click()
	await page.getByRole("option", { name: "Loop until replaced", exact: true }).click()
	await page.getByLabel("Available to Clara", { exact: true }).last().uncheck()
	await page.getByRole("button", { name: "Save sound library", exact: true }).click()
	await expect
		.poll(
			async () =>
				((await (await context.request.get("/api/audio/sounds")).json()) as SoundCatalog).presets.find(
					(preset) => preset.name === "random-laughter",
				)?.loop,
		)
		.toBe(true)
	const panel = page.getByRole("region", { name: "Preset preview", exact: true })
	expect(await panel.getByLabel("Repeat preview", { exact: true }).isChecked()).toBe(true)
	await panel.getByRole("button", { name: "Play preset", exact: true }).click()
	const audio = panel.getByLabel("Sound preview", { exact: true })
	await expect.poll(() => audio.evaluate((node: HTMLAudioElement) => node.readyState >= 1)).toBe(true)
	const rendered = page.waitForResponse(
		(response) => response.url().endsWith("/api/audio/sounds/preview") && response.request().method() === "POST",
	)
	await audio.evaluate((node) => node.dispatchEvent(new Event("ended")))
	expect((await rendered).ok()).toBe(true)
	await panel.getByRole("button", { name: "Stop preview", exact: true }).click()
	const playback = page.waitForRequest(
		(request) => request.url().endsWith("/api/audio/sounds/playback") && request.method() === "POST",
	)
	await panel.getByRole("button", { name: "Test on Clara's speakers", exact: true }).click()
	expect((await playback).postDataJSON()).toMatchObject({ sequence: "random-laughter" })
	await page.getByRole("button", { name: "Stop host playback", exact: true }).click()
	await page.getByRole("tab", { name: "Runtime", exact: true }).click()
	await page.getByRole("combobox", { name: "Default breathing sound", exact: true }).click()
	expect(await page.getByRole("option", { name: "random-laughter (looping preset)", exact: true }).count()).toBe(1)
	expect(await page.getByRole("option", { name: "laughing-pause (looping preset)", exact: true }).count()).toBe(0)
	await page.getByRole("option", { name: "random-laughter (looping preset)", exact: true }).click()
	const saved = await context.request.post("/api/settings/user-preferences", {
		data: { workspace: "", defaultBreathingPreset: "sfx:random-laughter" },
	})
	expect(saved.ok(), await saved.text()).toBe(true)
	expect(pageErrors).toEqual([])
})
