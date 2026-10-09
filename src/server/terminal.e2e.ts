import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core"
import type { ServerType } from "@hono/node-server"
import { WebSocket } from "ws"

let root: string, server: ServerType, baseURL: string, browser: Browser, context: BrowserContext, page: Page
let closeTerminals: () => void

beforeAll(async () => {
	root = mkdtempSync(join(tmpdir(), "clara-terminal-"))
	vi.resetModules()
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: root,
		SHARED_DIR: join(root, "shared"),
		USERS_DIR: join(root, "users"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_TASK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
	}))
	const { createApp } = await import("./app")
	const { serve } = await import("@hono/node-server")
	const { attachTerminalServer } = await import("./terminal")
	const app = createApp()
	const port = await new Promise<number>((resolve) => {
		server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }, (info) => resolve(info.port))
		closeTerminals = attachTerminalServer(server)
	})
	baseURL = `http://127.0.0.1:${port}`
	browser = await chromium.launch({ headless: true })
	context = await browser.newContext({ baseURL, viewport: { width: 1280, height: 900 } })
	expect((await context.request.post("/api/auth/login", { data: { userId: "user-1", pin: "0000" } })).ok()).toBe(true)
	page = await context.newPage()
	page.setDefaultTimeout(10000)
}, 30000)

afterAll(async () => {
	await context?.close()
	await browser?.close()
	closeTerminals?.()
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	rmSync(root, { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/paths")
})

it("rejects unauthenticated and cross-origin shell connections", async () => {
	async function rejected(origin: string) {
		return new Promise<number>((resolve, reject) => {
			const socket = new WebSocket(baseURL.replace("http:", "ws:") + "/api/terminal/ws", { origin })
			socket.on("unexpected-response", (_, response) => {
				response.resume()
				socket.terminate()
				resolve(response.statusCode ?? 0)
			})
			socket.on("open", () => {
				socket.terminate()
				reject(new Error("Unauthorized terminal connected"))
			})
			socket.on("error", () => undefined)
		})
	}
	expect(await rejected(baseURL)).toBe(401)
	expect(await rejected("http://unrelated.example")).toBe(403)
})

it("executes in a real TTY and resizes the page and terminal together", async () => {
	await page.goto("/app/chat")
	await page.getByRole("button", { name: "Open terminal", exact: true }).click()
	await page
		.getByRole("status")
		.filter({ hasText: /^Connected$/ })
		.waitFor()
	const main = page.locator(".app-main")
	const terminal = page.getByRole("region", { name: "Terminal", exact: true })
	const initialMain = (await main.boundingBox())!
	const initialTerminal = (await terminal.boundingBox())!
	expect(initialMain.height).toBeGreaterThan(350)
	expect(initialTerminal.height).toBeGreaterThan(350)
	expect(initialTerminal.y).toBeGreaterThanOrEqual(initialMain.y + initialMain.height)

	await page.locator(".xterm-helper-textarea").focus()
	await page.keyboard.type("test -t 0 && printf 'REAL_PTY_OK\\n'; tty; printf 'SIZE_START '; stty size")
	await page.keyboard.press("Enter")
	await expect.poll(() => page.locator(".xterm-rows").textContent()).toContain("/dev/pts/")
	const before = (await page.locator(".xterm-rows").textContent())!
	expect(before).toContain("REAL_PTY_OK")
	const initialRows = Number(/SIZE_START (\d+) \d+/.exec(before)?.[1])
	expect(initialRows).toBeGreaterThan(5)

	const divider = page.getByRole("separator", { name: "Resize terminal" })
	const bounds = (await divider.boundingBox())!
	await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + 4)
	await page.mouse.down()
	await page.mouse.move(bounds.x + bounds.width / 2, bounds.y - 150, { steps: 5 })
	await page.mouse.up()
	expect((await main.boundingBox())!.height).toBeLessThan(initialMain.height - 100)
	expect((await terminal.boundingBox())!.height).toBeGreaterThan(initialTerminal.height + 100)
	await page.locator(".xterm-helper-textarea").focus()
	await page.keyboard.type("printf 'SIZE_END '; stty size")
	await page.keyboard.press("Enter")
	await expect
		.poll(async () => Number(/SIZE_END (\d+) \d+/.exec((await page.locator(".xterm-rows").textContent())!)?.[1]))
		.toBeGreaterThan(initialRows)
	await page.getByRole("button", { name: "Close terminal pane" }).click()
	await terminal.waitFor({ state: "detached" })
	expect((await main.boundingBox())!.height).toBeGreaterThan(initialMain.height + 100)
})
