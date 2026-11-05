import { startTestGoHost } from "./test-go-host"
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core"
import type { ServerType } from "@hono/node-server"
import { WebSocket } from "ws"
import { nativeFixture, type NativeFixture } from "../../apps/clara-ui/scripts/native-fixture.mjs"

let root: string, server: ServerType, baseURL: string, browser: Browser, context: BrowserContext, page: Page
let closeTerminals: () => void
let nativeUI: NativeFixture, nativeContext: BrowserContext, nativePage: Page

let front: Awaited<ReturnType<typeof startTestGoHost>>

beforeAll(async () => {
	root = mkdtempSync(join(tmpdir(), "clara-terminal-"))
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
	const { withLocalServiceRequestMarker } = await import("./local-service-request")
	const { serve } = await import("@hono/node-server")
	const { attachAppWebSockets: attachTerminalServer } = await import("./app-websockets")
	const app = createApp()
	const port = await new Promise<number>((resolve) => {
		server = serve(
			{
				fetch: (request, env) => app.fetch(withLocalServiceRequestMarker(request, env, true)),
				port: 0,
				hostname: "127.0.0.1",
			},
			(info) => resolve(info.port),
		)
		closeTerminals = attachTerminalServer(server)
	})
	front = await startTestGoHost(port, root)
	baseURL = front.url
	browser = await chromium.launch({ headless: true })
	context = await browser.newContext({ baseURL, viewport: { width: 1280, height: 900 } })
	expect((await context.request.post("/api/auth/login", { data: { userId: "user-1", pin: "0000" } })).ok()).toBe(true)
	page = await context.newPage()
	page.setDefaultTimeout(10000)
	nativeUI = await nativeFixture({
		coreBaseUrl: `http://127.0.0.1:${port}`,
		serviceAuthPath: join(root, "shared/service-auth.json"),
	})
	nativeContext = await nativeUI.browser.newContext({
		baseURL: `http://127.0.0.1:${nativeUI.port}`,
		viewport: { width: 390, height: 844 },
	})
	expect((await nativeContext.request.post("/api/auth/login", { data: { userId: "user-1", pin: "0000" } })).ok()).toBe(
		true,
	)
	nativePage = await nativeContext.newPage()
	nativePage.setDefaultTimeout(10000)
	await nativePage.route("**/api/**", (route) => {
		if (new URL(route.request().url()).pathname.startsWith("/api/auth/")) return route.continue()
		return route.fulfill({ status: 503, json: { message: "Isolated terminal fixture" } })
	})
}, 30000)

afterAll(async () => {
	await nativeContext?.close()
	await nativeUI?.close()
	await context?.close()
	await browser?.close()
	await front?.close()
	closeTerminals?.()
	await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()))
	rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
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
	await page.getByRole("button", { name: "Hide terminal pane" }).click()
	await terminal.waitFor({ state: "hidden" })
	expect((await main.boundingBox())!.height).toBeGreaterThan(initialMain.height + 100)
})

it("preserves shells when hidden or switched and closes only the selected session", async () => {
	await page.goto("/app/chat")
	await page.getByRole("button", { name: "Open terminal", exact: true }).click()
	await page
		.getByRole("status")
		.filter({ hasText: /^Connected$/ })
		.waitFor()
	const panel = () => page.getByRole("tabpanel")
	const text = () => panel().locator(".xterm-rows").textContent()
	async function command(value: string) {
		await panel().locator(".xterm-helper-textarea").focus()
		await page.keyboard.type(value)
		await page.keyboard.press("Enter")
	}
	const alive = (pid: number) => {
		try {
			process.kill(pid, 0)
			return true
		} catch {
			return false
		}
	}
	await command("export SESSION_VALUE=kept; cd /tmp; printf '\\nFIRST_PID=%s\\n' \"$$\"")
	await expect.poll(text).toMatch(/FIRST_PID=\d+/)
	const firstPid = Number(/FIRST_PID=(\d+)/.exec((await text())!)![1])
	await page.getByRole("button", { name: "Hide terminal", exact: true }).click()
	expect(alive(firstPid)).toBe(true)
	await page.getByRole("button", { name: "Open terminal", exact: true }).click()
	await command('printf \'\\nREOPEN=%s:%s:%s\\n\' "$SESSION_VALUE" "$PWD" "$$"')
	await expect.poll(text).toContain(`REOPEN=kept:/tmp:${firstPid}`)

	await page.getByRole("button", { name: "New terminal session" }).click()
	await page
		.getByRole("status")
		.filter({ hasText: /^Connected$/ })
		.waitFor()
	await command("printf '\\nSECOND_PID=%s\\n' \"$$\"")
	await expect.poll(text).toMatch(/SECOND_PID=\d+/)
	const secondPid = Number(/SECOND_PID=(\d+)/.exec((await text())!)![1])
	expect(secondPid).not.toBe(firstPid)
	await page.getByRole("tab", { name: "Terminal 1", exact: true }).click()
	await expect.poll(text).toContain(`REOPEN=kept:/tmp:${firstPid}`)
	await command('printf \'\\nSWITCH=%s:%s\\n\' "$SESSION_VALUE" "$$"')
	await expect.poll(text).toContain(`SWITCH=kept:${firstPid}`)
	await page.getByRole("tab", { name: "Terminal 2", exact: true }).click()
	await page.getByRole("button", { name: "Close Terminal 1", exact: true }).click()
	await expect.poll(() => alive(firstPid)).toBe(false)
	expect(alive(secondPid)).toBe(true)
	await expect.poll(text).toContain(`SECOND_PID=${secondPid}`)
	await page.getByRole("button", { name: "Close Terminal 2", exact: true }).click()
	await expect.poll(() => alive(secondPid)).toBe(false)
	await page.getByRole("region", { name: "Terminal", exact: true }).waitFor({ state: "hidden" })
	await page.getByRole("button", { name: "Open terminal", exact: true }).click()
	await page.getByRole("tab", { name: "Terminal 3", exact: true }).waitFor()
	await page
		.getByRole("status")
		.filter({ hasText: /^Connected$/ })
		.waitFor()
	await page.getByRole("button", { name: "Close Terminal 3", exact: true }).click()
})

it("preserves Unicode across large browser input chunks", async () => {
	await page.goto("/app/chat")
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

it("keeps a real native PTY through page navigation, theme, hide, resize and independent tab closure", async () => {
	await nativePage.goto("/more")
	await nativePage
		.getByRole("navigation", { name: "More destinations", exact: true })
		.getByRole("link", { name: "Overview", exact: true })
		.waitFor()
	await nativePage.getByRole("button", { name: "Open menu", exact: true }).click()
	await nativePage.getByRole("button", { name: "Open terminal", exact: true }).click()
	const terminal = nativePage.getByRole("region", { name: "Terminal", exact: true }),
		panel = () => terminal.getByRole("tabpanel"),
		text = () => panel().locator(".xterm-rows").textContent(),
		command = async (value: string) => {
			await panel().locator(".xterm-helper-textarea").focus()
			await nativePage.keyboard.type(value)
			await nativePage.keyboard.press("Enter")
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
	await command(
		"export NATIVE_SESSION=kept; cd /tmp; test -t 0 && printf '\\nNATIVE_TTY_OK\\n'; tty; printf '\\nNATIVE_PID=%s\\n' \"$$\"; printf 'NATIVE_SIZE='; stty size",
	)
	await expect.poll(text).toMatch(/NATIVE_PID=\d+/)
	let output = (await text())!
	expect(output).toContain("NATIVE_TTY_OK")
	expect(output).toContain("/dev/pts/")
	const firstPid = Number(/NATIVE_PID=(\d+)/.exec(output)![1]),
		rows = Number(/NATIVE_SIZE=(\d+) \d+/.exec(output)?.[1])
	expect(firstPid).toBeGreaterThan(0)
	expect(rows).toBeGreaterThan(3)
	const main = nativePage.locator("#clara-page"),
		height = (await main.boundingBox())!.height,
		divider = nativePage.getByRole("separator", { name: "Resize terminal", exact: true })
	const screenHeight = (await screen.boundingBox())!.height
	await divider.focus()
	await nativePage.keyboard.press("ArrowUp")
	expect((await main.boundingBox())!.height).toBeLessThan(height)
	await expect.poll(async () => (await screen.boundingBox())!.height).toBeGreaterThan(screenHeight)
	await command("printf '\\nNATIVE_RESIZED='; stty size")
	await expect.poll(async () => Number(/NATIVE_RESIZED=(\d+) \d+/.exec((await text())!)?.[1])).toBeGreaterThan(rows)
	await nativePage
		.getByRole("navigation", { name: "More destinations", exact: true })
		.getByRole("link", { name: "Overview", exact: true })
		.click()
	await nativePage.getByRole("heading", { name: "Overview", exact: true }).waitFor()
	await command('printf \'\\nNATIVE_NAV=%s:%s:%s\\n\' "$NATIVE_SESSION" "$PWD" "$$"')
	await expect.poll(text).toContain(`NATIVE_NAV=kept:/tmp:${firstPid}`)
	await nativePage.getByRole("button", { name: "Open menu", exact: true }).click()
	await nativePage.getByRole("button", { name: "Light mode", exact: true }).click()
	await terminal.getByRole("button", { name: "Hide terminal pane", exact: true }).click()
	expect(alive(firstPid)).toBe(true)
	await nativePage.getByRole("button", { name: "Open menu", exact: true }).click()
	await nativePage.getByRole("button", { name: "Open terminal", exact: true }).click()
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
	await nativePage.getByRole("button", { name: "Open menu", exact: true }).click()
	await nativePage.getByRole("button", { name: "Open terminal", exact: true }).click()
	await terminal.getByRole("tab", { name: "Terminal 3", exact: true }).waitFor()
	await terminal.getByRole("button", { name: "Close Terminal 3", exact: true }).click()
})

it("closes native shell processes when its actual authenticated session is revoked", async () => {
	await nativePage.goto("/more")
	await nativePage
		.getByRole("navigation", { name: "More destinations", exact: true })
		.getByRole("link", { name: "Overview", exact: true })
		.waitFor()
	await nativePage.getByRole("button", { name: "Open menu", exact: true }).click()
	await nativePage.getByRole("button", { name: "Open terminal", exact: true }).click()
	const terminal = nativePage.getByRole("region", { name: "Terminal", exact: true })
	await terminal
		.getByRole("status")
		.filter({ hasText: /^Connected$/ })
		.waitFor()
	await terminal.locator(".xterm-helper-textarea").focus()
	await nativePage.keyboard.type("printf '\\nLOGOUT_PID=%s\\n' \"$$\"")
	await nativePage.keyboard.press("Enter")
	await expect.poll(() => terminal.locator(".xterm-rows").textContent()).toMatch(/LOGOUT_PID=\d+/)
	const pid = Number(/LOGOUT_PID=(\d+)/.exec((await terminal.locator(".xterm-rows").textContent())!)![1])
	expect((await nativeContext.request.post("/api/auth/logout")).ok()).toBe(true)
	await nativePage.evaluate(() => window.dispatchEvent(new Event("focus")))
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
