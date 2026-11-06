import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core"
import type { ServerType } from "@hono/node-server"
import { WebSocket } from "ws"

let root: string, server: ServerType, baseURL: string, browser: Browser, context: BrowserContext, page: Page

beforeAll(async () => {
	root = join(mkdtempSync(join(tmpdir(), "clara-terminal-")), ".clara")
	mkdirSync(root, { recursive: true })
	mkdirSync(join(root, "shared"))
	writeFileSync(join(root, "shared/service-auth.json"), JSON.stringify({ token: "frontdoor-fixture" }))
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
	const { createApp } = await import("./app")

	const { serve } = await import("./test-server")

	const app = createApp()
	const port = await new Promise<number>((resolve) => {
		server = serve(
			{
				fetch: (request) => app.fetch(request),
				port: 0,
				hostname: "127.0.0.1",
			},
			(info) => resolve(info.port),
		)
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
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	rmSync(join(root, ".."), { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/paths")
})

it("rejects unauthenticated, cross-origin and mismatched-profile shell connections", async () => {
	async function rejected(origin: string, expectedUser = "", cookie = "") {
		return new Promise<number>((resolve, reject) => {
			const url = new URL("/api/terminal/ws", baseURL.replace("http:", "ws:"))
			if (expectedUser) url.searchParams.set("expectedUser", expectedUser)
			const socket = new WebSocket(url, { origin, headers: cookie ? { cookie } : {} })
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
	const cookie = (await context.cookies()).map((item) => item.name + "=" + item.value).join("; ")
	expect(await rejected(baseURL, "user-2", cookie)).toBe(409)
})

it("accepts the matching expected profile without changing the terminal upgrade contract", async () => {
	const cookie = (await context.cookies()).map((item) => item.name + "=" + item.value).join("; ")
	await new Promise<void>((resolve, reject) => {
		const socket = new WebSocket(baseURL.replace("http:", "ws:") + "/api/terminal/ws?expectedUser=user-1", {
			origin: baseURL,
			headers: { cookie },
		})
		socket.once("unexpected-response", (_, response) => {
			response.resume()
			socket.terminate()
			reject(Error("Matching terminal profile rejected"))
		})
		socket.once("open", () => socket.close())
		socket.once("close", () => resolve())
		socket.once("error", reject)
	})
})

it("keeps a real native PTY through page navigation, theme, hide, resize and independent tab closure", async () => {
	await page.goto("/more")
	let resizedRows = 0
	page.on("websocket", (socket) => {
		if (!new URL(socket.url()).pathname.endsWith("/api/terminal/ws")) return
		socket.on("framesent", ({ payload }) => {
			const frame = JSON.parse(String(payload)) as { type?: string; rows?: number }
			if (frame.type === "resize" && typeof frame.rows === "number") resizedRows = frame.rows
		})
	})
	await page
		.getByRole("navigation", { name: "More destinations", exact: true })
		.getByRole("link", { name: "Overview", exact: true })
		.waitFor()
	await page.getByRole("button", { name: "Open menu", exact: true }).click()
	await page.getByRole("button", { name: "Open terminal", exact: true }).click()
	const terminal = page.getByRole("region", { name: "Terminal", exact: true }),
		panel = () => terminal.getByRole("tabpanel"),
		text = () => panel().locator(".xterm-rows").textContent(),
		command = async (value: string) => {
			await panel().locator(".xterm-helper-textarea").focus()
			await page.keyboard.type(value)
			await page.keyboard.press("Enter")
		},
		alive = (pid: number) => {
			try {
				process.kill(pid, 0)
				return true
			} catch {
				return false
			}
		}
	await terminal
		.getByRole("status")
		.filter({ hasText: /^Connected$/ })
		.waitFor()
	// Socket admission may precede the pane's first browser layout. Establish a fitted
	// viewport before asking the PTY for the baseline; input then follows its resize frame.
	const screen = panel().locator(".xterm-screen"),
		host = panel().locator("clara-terminal")
	await expect
		.poll(async () => {
			const rendered = await screen.boundingBox(),
				bounds = await host.boundingBox()
			return (
				!!rendered &&
				!!bounds &&
				rendered.height > 0 &&
				rendered.width > 0 &&
				rendered.height <= bounds.height + 1 &&
				rendered.width <= bounds.width + 1
			)
		})
		.toBe(true)
	await expect.poll(() => resizedRows).toBeGreaterThan(3)
	await command(
		"export NATIVE_SESSION=kept; cd /tmp; test -t 0 && printf '\\nNATIVE_TTY_OK\\n'; tty; printf '\\nNATIVE_PID=%s\\n' \"$$\"; printf 'NATIVE_SIZE='; stty size",
	)
	await expect.poll(text).toMatch(/NATIVE_PID=\d+/)
	await expect.poll(text).toMatch(/NATIVE_SIZE=\d+ \d+/)
	let output = (await text())!
	expect(output).toContain("NATIVE_TTY_OK")
	expect(output).toContain("/dev/pts/")
	const firstPid = Number(/NATIVE_PID=(\d+)/.exec(output)![1]),
		rows = Number(/NATIVE_SIZE=(\d+) \d+/.exec(output)?.[1])
	expect(firstPid).toBeGreaterThan(0)
	expect(rows).toBeGreaterThan(3)
	const main = page.locator("#clara-page"),
		height = (await main.boundingBox())!.height,
		divider = page.getByRole("separator", { name: "Resize terminal", exact: true })
	const screenHeight = (await screen.boundingBox())!.height
	await divider.focus()
	await page.keyboard.press("ArrowUp")
	expect((await main.boundingBox())!.height).toBeLessThan(height)
	await expect.poll(async () => (await screen.boundingBox())!.height).toBeGreaterThan(screenHeight)
	// Layout can change before ResizeObserver fits the terminal. Observe the
	// actual resize frame so shell input follows that frame on the same socket.
	await expect.poll(() => resizedRows).toBeGreaterThan(rows)
	await command("printf '\\nNATIVE_RESIZED='; stty size")
	await expect.poll(async () => Number(/NATIVE_RESIZED=(\d+) \d+/.exec((await text())!)?.[1])).toBeGreaterThan(rows)
	await page
		.getByRole("navigation", { name: "More destinations", exact: true })
		.getByRole("link", { name: "Overview", exact: true })
		.click()
	await page.getByRole("heading", { name: "Overview", exact: true }).waitFor()
	await command('printf \'\\nNATIVE_NAV=%s:%s:%s\\n\' "$NATIVE_SESSION" "$PWD" "$$"')
	await expect.poll(text).toContain(`NATIVE_NAV=kept:/tmp:${firstPid}`)
	await page.getByRole("button", { name: "Open menu", exact: true }).click()
	await page.getByRole("button", { name: "Light mode", exact: true }).click()
	await terminal.getByRole("button", { name: "Hide terminal pane", exact: true }).click()
	expect(alive(firstPid)).toBe(true)
	await page.getByRole("button", { name: "Open menu", exact: true }).click()
	await page.getByRole("button", { name: "Open terminal", exact: true }).click()
	await command('printf \'\\nNATIVE_REOPEN=%s:%s\\n\' "$NATIVE_SESSION" "$$"')
	await expect.poll(text).toContain(`NATIVE_REOPEN=kept:${firstPid}`)
	await terminal.getByRole("button", { name: "New terminal session", exact: true }).click()
	await terminal.getByRole("tab", { name: "Terminal 2", exact: true }).waitFor()
	await terminal
		.getByRole("status")
		.filter({ hasText: /^Connected$/ })
		.last()
		.waitFor()
	await command("printf '\\nNATIVE_SECOND_PID=%s\\n' \"$$\"")
	await expect.poll(text).toMatch(/NATIVE_SECOND_PID=\d+/)
	output = (await text())!
	const secondPid = Number(/NATIVE_SECOND_PID=(\d+)/.exec(output)![1])
	expect(secondPid).not.toBe(firstPid)
	await terminal.getByRole("button", { name: "Close Terminal 1", exact: true }).click()
	await expect.poll(() => alive(firstPid)).toBe(false)
	expect(alive(secondPid)).toBe(true)
	await terminal.getByRole("button", { name: "Close Terminal 2", exact: true }).click()
	await expect.poll(() => alive(secondPid)).toBe(false)
	await terminal.waitFor({ state: "hidden" })
	await page.getByRole("button", { name: "Open menu", exact: true }).click()
	await page.getByRole("button", { name: "Open terminal", exact: true }).click()
	await terminal.getByRole("tab", { name: "Terminal 3", exact: true }).waitFor()
	await terminal.getByRole("button", { name: "Close Terminal 3", exact: true }).click()
})

it("preserves Unicode across large browser input chunks", async () => {
	await page.goto("/more")
	await page.getByRole("button", { name: "Open menu", exact: true }).click()
	await page.getByRole("button", { name: "Open terminal", exact: true }).click()
	await page
		.getByRole("status")
		.filter({ hasText: /^Connected$/ })
		.waitFor()
	const payload = "a".repeat(8191) + "🐶z"
	const ready = join(root, "input-ready")
	const output = join(root, "input-result")
	await page.locator(".xterm-helper-textarea").focus()
	await page.keyboard.type(
		`stty -echo -icanon; python3 -c 'import pathlib,sys; pathlib.Path("${ready}").touch(); pathlib.Path("${output}").write_bytes(sys.stdin.buffer.read(${Buffer.byteLength(payload)}))'; exit`,
	)
	await page.keyboard.press("Enter")
	await expect.poll(() => existsSync(ready)).toBe(true)
	await page.locator(".xterm-helper-textarea").evaluate((element, text) => {
		const clipboardData = new DataTransfer()
		clipboardData.setData("text/plain", text)
		element.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }))
	}, payload)
	await expect.poll(() => existsSync(output)).toBe(true)
	const received = readFileSync(output)
	expect({ bytes: received.length, tail: received.subarray(-12).toString("hex") }).toEqual({
		bytes: Buffer.byteLength(payload),
		tail: Buffer.from(payload).subarray(-12).toString("hex"),
	})
	expect(received.equals(Buffer.from(payload))).toBe(true)
	await page.getByRole("button", { name: "Close Terminal 1", exact: true }).click()
})

it("closes native shell processes when its actual authenticated session is revoked", async () => {
	await page.goto("/more")
	await page
		.getByRole("navigation", { name: "More destinations", exact: true })
		.getByRole("link", { name: "Overview", exact: true })
		.waitFor()
	await page.getByRole("button", { name: "Open menu", exact: true }).click()
	await page.getByRole("button", { name: "Open terminal", exact: true }).click()
	const terminal = page.getByRole("region", { name: "Terminal", exact: true })
	await terminal
		.getByRole("status")
		.filter({ hasText: /^Connected$/ })
		.waitFor()
	await terminal.locator(".xterm-helper-textarea").focus()
	await page.keyboard.type("printf '\\nLOGOUT_PID=%s\\n' \"$$\"")
	await page.keyboard.press("Enter")
	await expect.poll(() => terminal.locator(".xterm-rows").textContent()).toMatch(/LOGOUT_PID=\d+/)
	const pid = Number(/LOGOUT_PID=(\d+)/.exec((await terminal.locator(".xterm-rows").textContent())!)![1])
	expect((await context.request.post("/api/auth/logout")).ok()).toBe(true)
	await page.evaluate(() => window.dispatchEvent(new Event("focus")))
	await expect
		.poll(() => {
			try {
				process.kill(pid, 0)
				return true
			} catch {
				return false
			}
		})
		.toBe(false)
	await terminal.waitFor({ state: "hidden" })
})
