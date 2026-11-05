import { startTestGoHost } from "./test-go-host"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer, type Server, type Socket } from "node:net"
import { afterAll, beforeAll, expect, it, vi } from "vitest"
import { chromium, type Browser, type BrowserContext } from "playwright-core"
import type { ServerType } from "@hono/node-server"
import { WebSocket } from "ws"
import { GuacamoleParser, instruction } from "../lib/server/desktop/protocol"

let directory: string, server: ServerType, gateway: Server, browser: Browser, context: BrowserContext, baseURL: string
let closeSockets: () => void
const upstream = new Set<Socket>()
const received: string[][] = []
const password = "e2e-private-password"
let front: Awaited<ReturnType<typeof startTestGoHost>>

beforeAll(async () => {
	directory = mkdtempSync(join(tmpdir(), "clara-desktop-e2e-"))
	mkdirSync(join(directory, "shared"))
	writeFileSync(join(directory, "shared/service-auth.json"), JSON.stringify({ token: "frontdoor-fixture" }))
	gateway = createServer((socket) => {
		upstream.add(socket)
		socket.on("close", () => upstream.delete(socket))
		const parser = new GuacamoleParser((parts) => {
			received.push(parts)
			if (parts[0] === "select")
				socket.write(
					instruction(
						"args",
						"VERSION_1_5_0",
						"hostname",
						"port",
						"username",
						"password",
						"security",
						"server-layout",
						"disable-audio",
					),
				)
			if (parts[0] === "connect")
				socket.write(
					instruction("ready", "test-connection") +
						instruction("name", "Test desktop") +
						instruction("size", "0", "640", "480") +
						instruction("rect", "0", "0", "0", "640", "480") +
						instruction("cfill", "14", "0", "40", "70", "90", "255") +
						instruction("sync", "123"),
				)
		})
		socket.setEncoding("utf8")
		socket.on("data", (data: string) => parser.push(data))
	})
	const port = await new Promise<number>((resolve) =>
		gateway.listen(0, "127.0.0.1", () => resolve((gateway.address() as { port: number }).port)),
	)
	writeFileSync(
		join(directory, "shared/desktop.json"),
		JSON.stringify({
			allowedUserIds: ["user-1"],
			username: "private-user",
			password,
			hostname: "127.0.0.1",
			port: 1024,
			guacdPort: port,
		}),
	)
	vi.resetModules()
	vi.doMock("$lib/server/core/paths", () => ({
		CLARA_DIR: directory,
		SHARED_DIR: join(directory, "shared"),
		USERS_DIR: join(directory, "users"),
		PLAYBOOKS_DIR: join(directory, "playbooks"),
		CLARA_SCOPE_ID: "clara",
		GLOBAL_PLAYBOOK_USER_ID: "clara",
		SHARED_MEMORY_USER_ID: "clara",
	}))
	const { createApp } = await import("./app")
	const { withLocalServiceRequestMarker } = await import("./local-service-request")
	const { serve } = await import("@hono/node-server")
	const { attachAppWebSockets } = await import("./app-websockets")
	const application = createApp()
	const httpPort = await new Promise<number>((resolve) => {
		server = serve(
			{
				fetch: (request, env) => application.fetch(withLocalServiceRequestMarker(request, env, true)),
				port: 0,
				hostname: "127.0.0.1",
			},
			(info) => resolve(info.port),
		)
		closeSockets = attachAppWebSockets(server)
	})
	front = await startTestGoHost(httpPort, directory)
	baseURL = front.url
	browser = await chromium.launch({ headless: true })
	context = await browser.newContext({ baseURL, viewport: { width: 1280, height: 900 } })
	expect((await context.request.post("/api/auth/login", { data: { userId: "user-1", pin: "0000" } })).ok()).toBe(true)
})
afterAll(async () => {
	await context?.close()
	await browser?.close()
	await front?.close()
	closeSockets?.()
	for (const socket of upstream) socket.destroy()
	await Promise.all([
		new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve())),
		new Promise<void>((resolve) => (gateway ? gateway.close(() => resolve()) : resolve())),
	])
	rmSync(directory, { recursive: true, force: true })
	vi.doUnmock("$lib/server/core/paths")
})

it("rejects anonymous and foreign-origin desktop sockets", async () => {
	expect((await fetch(baseURL + "/api/desktop")).status).toBe(401)
	for (const [origin, expected] of [
		[baseURL, 401],
		["http://other.example", 403],
	] as const) {
		const status = await new Promise<number>((resolve, reject) => {
			const ws = new WebSocket(baseURL.replace("http:", "ws:") + "/api/desktop/ws", { origin })
			ws.on("unexpected-response", (_, response) => {
				response.resume()
				ws.terminate()
				resolve(response.statusCode ?? 0)
			})
			ws.on("open", () => {
				ws.terminate()
				reject(new Error("Unauthorized desktop connected"))
			})
			ws.on("error", () => undefined)
		})
		expect(status).toBe(expected)
	}
	expect(upstream.size).toBe(0)
})
it("opens from More, draws an actual Guacamole frame, sends input and disconnects without exposing credentials", async () => {
	const result = await context.request.get("/api/desktop")
	expect(await result.json()).toEqual({ available: true })
	const page = await context.newPage()
	const traffic: string[] = []
	page.on("websocket", (ws) => {
		if (ws.url().includes("/api/desktop/ws")) ws.on("framereceived", (frame) => traffic.push(String(frame.payload)))
	})
	await page.goto("/app/more")
	await page.getByRole("button", { name: "Desktop", exact: true }).click()
	expect(upstream.size).toBe(0)
	await page.getByRole("button", { name: "Connect", exact: true }).click()
	await expect
		.poll(() =>
			page
				.getByRole("status")
				.filter({ hasText: /^Connected$/ })
				.count(),
		)
		.toBe(1)
	await expect
		.poll(() =>
			page
				.locator(".desktop-surface canvas")
				.first()
				.evaluate((element) =>
					Array.from((element as HTMLCanvasElement).getContext("2d")!.getImageData(10, 10, 1, 1).data),
				),
		)
		.toEqual([40, 70, 90, 255])
	await page.screenshot({ path: "/tmp/clara-desktop-viewer.png", fullPage: true })
	const remote = page.getByRole("region", { name: "Clara desktop" })
	await remote.click()
	await page.keyboard.type("test")
	await expect.poll(() => received.some((row) => row[0] === "key" && row[1] === "116")).toBe(true)
	await page.getByRole("button", { name: "Clipboard", exact: true }).click()
	await page.getByLabel("Clipboard text").fill("Pasta 🍝")
	await page.getByRole("button", { name: "Send to desktop" }).click()
	await expect
		.poll(() =>
			received.some((row) => row[0] === "blob" && Buffer.from(row[2], "base64").toString().includes("Pasta")),
		)
		.toBe(true)
	expect(received.find((row) => row[0] === "connect")).toEqual([
		"connect",
		"VERSION_1_5_0",
		"127.0.0.1",
		"1024",
		"private-user",
		password,
		"nla",
		"en-us-qwerty",
		"true",
	])
	expect(traffic.join("")).not.toContain(password)
	await page.getByRole("button", { name: "Disconnect", exact: true }).click()
	await expect.poll(() => upstream.size).toBe(0)
	await page.getByRole("button", { name: "Connect", exact: true }).click()
	await expect.poll(() => upstream.size).toBe(1)
	await page.getByRole("button", { name: "Fullscreen", exact: true }).click()
	await expect.poll(() => page.evaluate(() => Boolean(document.fullscreenElement))).toBe(true)
	await page.getByRole("button", { name: "Fullscreen", exact: true }).click()
	await page.setViewportSize({ width: 390, height: 844 })
	await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
	await page.screenshot({ path: "/tmp/clara-desktop-viewer-mobile.png", fullPage: true })
	await page.goto("/app/more")
	await expect.poll(() => upstream.size).toBe(0)
	await page.close()
})
it("denies other accounts and prevents a client from replacing the server-owned handshake", async () => {
	expect((await context.request.post("/api/users", { data: { id: "user-2", label: "Other account" } })).ok()).toBe(
		true,
	)
	const foreign = await browser.newContext({ baseURL })
	expect((await foreign.request.post("/api/auth/login", { data: { userId: "user-2", pin: "0000" } })).ok()).toBe(true)
	expect(await (await foreign.request.get("/api/desktop")).json()).toEqual({ available: false })
	const foreignCookie = (await foreign.cookies()).map((c) => `${c.name}=${c.value}`).join("; ")
	const denied = await new Promise<number>((resolve, reject) => {
		const ws = new WebSocket(baseURL.replace("http:", "ws:") + "/api/desktop/ws", "guacamole", {
			origin: baseURL,
			headers: { cookie: foreignCookie },
		})
		ws.on("close", (code) => resolve(code))
		ws.on("error", reject)
	})
	expect(denied).toBe(1008)
	expect(upstream.size).toBe(0)
	await foreign.close()
	const cookie = (await context.cookies()).map((c) => `${c.name}=${c.value}`).join("; ")
	const before = received.length
	const code = await new Promise<number>((resolve, reject) => {
		const ws = new WebSocket(
			baseURL.replace("http:", "ws:") + "/api/desktop/ws?hostname=untrusted&password=forged",
			"guacamole",
			{ origin: baseURL, headers: { cookie } },
		)
		ws.on("message", () => ws.send(instruction("connect", "untrusted")))
		ws.on("close", (code) => resolve(code))
		ws.on("error", reject)
	})
	expect(code).toBe(1008)
	expect(received.slice(before).some((row) => row.includes("untrusted") || row.includes("forged"))).toBe(false)
	await expect.poll(() => upstream.size).toBe(0)
})
