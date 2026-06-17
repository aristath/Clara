import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core"
import type { ServerType } from "@hono/node-server"

/**
 * Guards the composer attachment flow end-to-end: choosing a file must upload it
 * (POST /api/assets) and render a pending image ready to send. Reproduces the bug
 * where the picked file went nowhere — the input's live FileList was cleared
 * (`value = ""`) before the async upload read it, so zero files were uploaded.
 */

let claraDir: string
let server: ServerType
let baseURL: string
let browser: Browser
let context: BrowserContext
let page: Page

beforeAll(async () => {
	claraDir = mkdtempSync(join(tmpdir(), "clara-upload-"))
	mkdirSync(join(claraDir, "tasks"), { recursive: true })
	vi.resetModules()
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: claraDir,
		SHARED_DIR: join(claraDir, "shared"),
		USERS_DIR: join(claraDir, "users"),
		TASKS_DIR: join(claraDir, "tasks"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_TASK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
	}))
	vi.doMock("$lib/server/scheduling/scheduler", () => ({
		ensureSchedulerStarted: vi.fn(() => Promise.resolve()),
		syncScheduler: vi.fn(() => Promise.resolve()),
	}))
	const { createApp } = await import("./app")
	const app = createApp()
	const { serve } = await import("@hono/node-server")
	const port = await new Promise<number>((resolve) => {
		server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
	})
	baseURL = `http://127.0.0.1:${port}`
	browser = await chromium.launch({ headless: true })
	context = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } })
	const login = await context.request.post(`${baseURL}/api/auth/login`, { data: { userId: "user-1", pin: "0000" } })
	expect(login.ok()).toBe(true)
	page = await context.newPage()
}, 120_000)

afterAll(async () => {
	await context?.close()
	await browser?.close()
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	if (claraDir) rmSync(claraDir, { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/paths")
	vi.doUnmock("$lib/server/scheduling/scheduler")
})

const PNG_1x1 = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
)

describe("composer attachment upload (browser e2e)", () => {
	it("uploads a chosen photo and shows it as a pending attachment", async () => {
		const uploads: number[] = []
		page.on("response", (r) => {
			if (r.url().includes("/api/assets") && r.request().method() === "POST") uploads.push(r.status())
		})

		await page.goto(`${baseURL}/app/chat`, { waitUntil: "domcontentloaded" })
		await page.getByLabel("Message").waitFor({ state: "visible" })

		const inputs = page.locator('input[type="file"]')
		const meta = await inputs.evaluateAll((els) =>
			els.map((e) => ({ accept: e.getAttribute("accept"), capture: e.getAttribute("capture") })),
		)
		const photos = inputs.nth(meta.findIndex((m) => m.accept === "image/*" && !m.capture))
		await photos.setInputFiles({ name: "photo.png", mimeType: "image/png", buffer: PNG_1x1 })

		// The pending thumbnail only appears if the file was uploaded and accepted.
		await page.locator(".pending-image img").first().waitFor({ state: "visible", timeout: 15_000 })
		expect(uploads).toEqual([201])
		expect(await page.locator(".pending-image img").count()).toBe(1)
	})
})
