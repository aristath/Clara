import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core"
import type { ServerType } from "@hono/node-server"

/**
 * Real browser e2e for the core "talk to Clara" flow: type a message, send it, and assert
 * it reaches POST /api/chat with that text and the optimistic user message renders. (The
 * assistant reply isn't asserted — the stub doesn't persist it, so the post-run message
 * refetch transiently replaces it; the send path is what this guards.)
 *
 * Crucially it removes `crypto.randomUUID` from the page BEFORE the app loads, to
 * reproduce Clara's actual runtime — served over plain HTTP on the LAN, a NON-secure
 * context where `crypto.randomUUID` is `undefined`. That guards the exact regression
 * that broke chat sending (2026-06-13): an unguarded `crypto.randomUUID()` in the send
 * handler threw, so nothing reached the backend — invisible to server logs and unit tests.
 *
 * `/api/chat` is intercepted and answered with a canned structured stream, so no real
 * LLM/model is needed; the point is the front-end send path, not the model.
 */

let claraDir: string
let server: ServerType
let baseURL: string
let browser: Browser
let context: BrowserContext
let page: Page

beforeAll(async () => {
	claraDir = mkdtempSync(join(tmpdir(), "clara-e2e-chat-"))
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
	context = await browser.newContext({ baseURL })
	// Authenticate via the real login endpoint (default user "user-1", default PIN "0000").
	const login = await context.request.post(`${baseURL}/api/auth/login`, { data: { userId: "user-1", pin: "0000" } })
	expect(login.ok()).toBe(true)
	page = await context.newPage()

	// Reproduce the plain-HTTP LAN runtime: a non-secure context exposes no crypto.randomUUID.
	await page.addInitScript(() => {
		try {
			Object.defineProperty(globalThis.crypto, "randomUUID", { value: undefined, configurable: true })
		} catch {
			/* some engines disallow the override; the production guard must not rely on it anyway */
		}
	})
}, 120_000)

afterAll(async () => {
	await context?.close()
	await browser?.close()
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	if (claraDir) rmSync(claraDir, { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/paths")
	vi.doUnmock("$lib/server/scheduling/scheduler")
})

describe("chat send (browser e2e)", () => {
	it("sends a message and posts it to /api/chat with crypto.randomUUID unavailable", async () => {
		// Answer /api/chat with a canned structured stream so the flow needs no real LLM, and
		// short-circuit the reconnect/abort GETs.
		await page.route("**/api/chat**", async (route) => {
			if (route.request().method() !== "POST") {
				await route.fulfill({ status: 204, body: "" })
				return
			}
			await route.fulfill({
				status: 200,
				headers: {
					"Content-Type": "text/plain; charset=utf-8",
					"X-Assistant-Message-Id": "999",
					"X-Chat-Run-Id": "e2e-run",
				},
				body: `${JSON.stringify({ type: "text", text: "Reply from the e2e stub." })}\n`,
			})
		})

		await page.goto(`${baseURL}/app/chat`, { waitUntil: "domcontentloaded" })

		const composer = page.getByLabel("Message")
		await composer.waitFor({ state: "visible" })
		await composer.fill("hello from e2e")

		// Send, and deterministically wait for the chat POST it must produce. If the send handler
		// threw (e.g. on an unguarded crypto.randomUUID, which is undefined here), this never fires.
		const [chatResponse] = await Promise.all([
			page.waitForResponse((r) => r.url().includes("/api/chat") && r.request().method() === "POST", {
				timeout: 15_000,
			}),
			page.getByRole("button", { name: "Send" }).click(),
		])

		expect(chatResponse.status()).toBe(200)
		expect(chatResponse.request().postData() ?? "").toContain("hello from e2e")
		// The optimistic user message is rendered — proof the send handler ran to completion.
		await page.getByText("hello from e2e").first().waitFor({ state: "visible", timeout: 15_000 })
	})
})
