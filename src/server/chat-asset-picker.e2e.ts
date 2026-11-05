import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { webkit, type Browser, type BrowserContext, type Page } from "playwright-core"
import type { ServerType } from "@hono/node-server"

/**
 * WebKit (Safari-engine) guard for the composer's "+" attachment menu. iOS Safari
 * only opens a file picker for an input activated by a genuine user gesture; a
 * scripted input.click() from a menu handler is blocked. This runs in WebKit (not
 * Chromium, which can't see the difference) and asserts each option — Camera,
 * Photos, Files — actually triggers a file chooser via its native <label>.
 */

let claraDir: string
let server: ServerType
let baseURL: string
let browser: Browser | null = null
let context: BrowserContext
let page: Page
// WebKit needs system libs Playwright doesn't bundle; skip cleanly where it can't launch.
let webkitAvailable = false

beforeAll(async () => {
	claraDir = join(mkdtempSync(join(tmpdir(), "clara-e2e-picker-")), ".clara")
	mkdirSync(claraDir, { recursive: true })
	mkdirSync(join(claraDir, "tasks"), { recursive: true })

	vi.resetModules()
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: claraDir,
		SHARED_DIR: join(claraDir, "shared"),
		USERS_DIR: join(claraDir, "users"),
		PLAYBOOKS_DIR: join(claraDir, "playbooks"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_PLAYBOOK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
	}))
	vi.doMock("$lib/server/playbooks/queue-worker", () => ({
		ensurePlaybookQueueStarted: vi.fn(() => Promise.resolve()),
	}))

	const { createApp } = await import("./app")
	const app = createApp()
	const { serve } = await import("./test-server")
	const port = await new Promise<number>((resolve) => {
		server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
	})
	baseURL = `http://127.0.0.1:${port}`

	try {
		browser = await webkit.launch({ headless: true })
	} catch {
		return // WebKit deps absent on this host; tests below skip.
	}
	webkitAvailable = true
	context = await browser.newContext({ baseURL, viewport: { width: 390, height: 844 } })
	const login = await context.request.post(`${baseURL}/api/auth/login`, { data: { userId: "user-1", pin: "0000" } })
	expect(login.ok()).toBe(true)
	page = await context.newPage()
}, 120_000)

afterAll(async () => {
	await context?.close()
	await browser?.close()
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	if (claraDir) rmSync(join(claraDir, ".."), { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/paths")
	vi.doUnmock("$lib/server/playbooks/queue-worker")
})

describe("composer attachment pickers open in WebKit/Safari", () => {
	for (const option of ["Camera", "Photos", "Files"]) {
		it(`opens a file chooser for "${option}"`, async (ctx) => {
			if (!webkitAvailable) {
				ctx.skip()
				return
			}
			await page.goto(`${baseURL}/app/chat`, { waitUntil: "domcontentloaded" })
			await page.getByLabel("Message").waitFor({ state: "visible" })
			await page.getByRole("button", { name: "Add attachment" }).click()
			await page.getByText(option, { exact: true }).waitFor({ state: "visible", timeout: 5000 })

			// The file chooser event only fires if the picker actually opened.
			const [chooser] = await Promise.all([
				page.waitForEvent("filechooser", { timeout: 8000 }),
				page.getByText(option, { exact: true }).click(),
			])
			expect(chooser).toBeTruthy()
		})
	}
})
