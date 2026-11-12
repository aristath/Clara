/* global document, window, innerWidth, Element, getComputedStyle */
import assert from "node:assert/strict"
import { nativeFixture } from "./native-fixture.mjs"
import { createServer } from "vite"
const loader = await createServer({ configFile: false, server: { middlewareMode: true }, appType: "custom" })
let GuacamoleParser, instruction
try {
	;({ GuacamoleParser, instruction } = await loader.ssrLoadModule("/src/server/desktop-test-support.ts"))
} finally {
	await loader.close()
}
const fixture = await nativeFixture(),
	{ browser, port } = fixture
try {
	const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true }),
		errors = [],
		received = []
	let profile = "user-1",
		available = true,
		failAccess = false,
		connections = 0,
		socket,
		closeCount = 0,
		delayAccess = false
	let held = Promise.withResolvers(),
		release = Promise.withResolvers()
	page.setDefaultTimeout(10000)
	page.on("pageerror", (error) => {
		errors.push(error.message)
		console.error(error.message)
	})
	await page.routeWebSocket("**/api/live/ws", (s) => s.close())
	await page.routeWebSocket("**/api/desktop/ws*", (remote) => {
		connections++
		socket = remote
		const parser = new GuacamoleParser((parts) => received.push(parts))
		remote.onMessage((raw) => parser.push(raw.toString()))
		remote.onClose(() => closeCount++)
		remote.send(
			instruction("", "00000000-0000-4000-8000-000000000001") +
				instruction("name", "Fixture desktop") +
				instruction("size", "0", "640", "480") +
				instruction("rect", "0", "0", "0", "640", "480") +
				instruction("cfill", "14", "0", "40", "70", "90", "255") +
				instruction("sync", "123"),
		)
	})
	await page.route("**/api/**", async (route) => {
		const request = route.request(),
			path = new URL(request.url()).pathname,
			json = (body, status = 200) => route.fulfill({ json: body, status })
		assert.equal(
			request.method(),
			"GET",
			"Desktop API only reads configuration; control uses its isolated protocol fixture",
		)
		if (path === "/api/auth/status")
			return json({
				authenticated: !!profile,
				activeUserId: profile,
				users: profile ? [{ id: profile, label: profile }] : [],
			})
		if (path === "/api/desktop") {
			if (request.headers()["x-clara-expected-user"] !== profile) return json({ message: "Profile changed" }, 409)
			const access = { available }
			if (delayAccess) {
				delayAccess = false
				held.resolve()
				await release.promise
			}
			return failAccess ? json({ message: "Access unavailable" }, 503) : json(access)
		}
		return json([])
	})
	await page.goto(`http://127.0.0.1:${port}/desktop`)
	const surface = page.getByRole("region", { name: "Clara desktop", exact: true }),
		status = page.getByRole("status").filter({ hasText: /^(Disconnected|Connecting…|Connected)$/ })
	const options = async (action) => {
		await page.getByRole("button", { name: "Desktop options", exact: true }).click()
		await page.getByRole("dialog").getByRole("button", { name: action, exact: true }).click()
	}
	await page.getByText("Clara’s desktop", { exact: true }).waitFor()
	assert.equal(connections, 0)
	available = false
	await page.getByRole("button", { name: "Connect", exact: true }).click()
	await page.getByRole("alert").filter({ hasText: "Desktop access is not configured" }).first().waitFor()
	assert.equal(connections, 0)
	available = true
	failAccess = true
	await page.getByRole("button", { name: "Connect", exact: true }).click()
	await page.getByRole("alert").filter({ hasText: "Could not check desktop access" }).first().waitFor()
	assert.equal(connections, 0)
	failAccess = false
	await page.getByRole("button", { name: "Connect", exact: true }).click()
	await status.filter({ hasText: /^Connected$/ }).waitFor()
	await page.waitForFunction(() => {
		const canvas = document.querySelector(".desktop-surface canvas")
		return (
			canvas && Array.from(canvas.getContext("2d").getImageData(10, 10, 1, 1).data).join(",") === "40,70,90,255"
		)
	})
	assert.equal(connections, 1)
	await surface.click()
	await page.keyboard.type("test")
	assert.ok(received.some((parts) => parts[0] === "key" && parts[1] === "116"))
	const beforeMouse = received.filter((parts) => parts[0] === "mouse").length
	const canvasBounds = await surface.locator("canvas").first().boundingBox()
	await page.touchscreen.tap(canvasBounds.x + canvasBounds.width / 2, canvasBounds.y + canvasBounds.height / 2)
	for (let i = 0; i < 200 && received.filter((parts) => parts[0] === "mouse").length <= beforeMouse; i++)
		await new Promise((resolve) => setTimeout(resolve, 20))
	// Real Guacamole keyboard/mouse/touch handlers and display scaling run in the browser.
	assert.ok(received.filter((parts) => parts[0] === "mouse").length > beforeMouse)
	socket.send(
		instruction("clipboard", "7", "text/plain") +
			instruction("blob", "7", Buffer.from("Remote 🍝").subarray(0, -2).toString("base64")) +
			instruction("blob", "7", Buffer.from("Remote 🍝").subarray(-2).toString("base64")) +
			instruction("end", "7"),
	)
	await options("Clipboard")
	const clipboard = page.getByRole("textbox", { name: "Clipboard text", exact: true })
	await page
		.waitForFunction(() => document.querySelector('[aria-label="Clipboard text"]').value === "Remote 🍝")
		.catch(async (error) => {
			console.error("Clipboard received:", JSON.stringify(await clipboard.inputValue()))
			throw error
		})
	await clipboard.fill("Local draft 🍝")
	socket.send(
		instruction("clipboard", "8", "text/plain") +
			instruction("blob", "8", Buffer.from("New remote").toString("base64")) +
			instruction("end", "8"),
	)
	await page.getByText("Your clipboard draft is kept while the desktop clipboard changes.", { exact: true }).waitFor()
	assert.equal(await clipboard.inputValue(), "Local draft 🍝")
	await page.getByRole("button", { name: "Send to desktop", exact: true }).click()
	await page.getByRole("dialog").waitFor({ state: "hidden" })
	assert.ok(
		received.some(
			(parts) => parts[0] === "blob" && Buffer.from(parts[2], "base64").toString().includes("Local draft 🍝"),
		),
	)
	await options("Clipboard")
	await clipboard.fill("Do not overwrite")
	await page.getByRole("button", { name: "Use desktop clipboard", exact: true }).click()
	assert.equal(await clipboard.inputValue(), "Local draft 🍝")
	await page.keyboard.press("Escape")
	await options("Fullscreen")
	await page.waitForFunction(() => !!document.fullscreenElement)
	await options("Fullscreen")
	await page.waitForFunction(() => !document.fullscreenElement)
	for (const width of [320, 390, 2048]) {
		await page.setViewportSize({ width, height: 844 })
		assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
		await page.waitForFunction(() => {
			const target = document.querySelector(".desktop-surface"),
				display = target.lastElementChild
			const frame = target.getBoundingClientRect(),
				bounds = display.getBoundingClientRect()
			return bounds.width <= frame.width + 1 && bounds.height <= frame.height + 1
		})
		const frame = await page.locator(".desktop-page").boundingBox(),
			bar = await page.locator(".clara-systembar").boundingBox()
		assert.ok(Math.abs(frame.width - (await page.locator("#clara-page").boundingBox()).width) < 1)
		assert.ok(Math.abs(frame.height + bar.height - 844) < 1, "Desktop fills the available screen height")
		const bounds = await surface.boundingBox()
		const padding = await page
			.locator(".desktop-page")
			.evaluate((el) => parseFloat(getComputedStyle(el).paddingBottom))
		assert.ok(
			Math.abs(bounds.y + bounds.height - (frame.y + frame.height - padding)) < 1,
			"Desktop surface fills the remaining height",
		)
		const display = await surface.locator(":scope > div").last().boundingBox()
		assert.ok(
			display.width <= bounds.width + 1 && display.height <= bounds.height + 1,
			"Remote display fits without horizontal overflow",
		)
	}
	await page.screenshot({ path: "/tmp/clara-native-desktop-desktop.png" })
	await page.setViewportSize({ width: 390, height: 844 })
	await page.screenshot({ path: "/tmp/clara-native-desktop-phone.png" })
	await options("Disconnect")
	await status.filter({ hasText: /^Disconnected$/ }).waitFor()
	assert.equal(await surface.locator("canvas").count(), 0)
	// Auth can change after the access read was accepted but before it replies.
	delayAccess = true
	await page.getByRole("button", { name: "Connect", exact: true }).click()
	await held.promise
	profile = "user-2"
	release.resolve()
	await page.waitForFunction(
		() => document.querySelector(".desktop-page")?._x_dataStack?.[0]?.connection === "disconnected",
	)
	await status.filter({ hasText: /^Disconnected$/ }).waitFor()
	assert.equal(connections, 1)
	assert.equal(await page.locator('[aria-label="Clipboard text"]').inputValue(), "")
	profile = "user-1"
	await page.reload()
	await page.getByRole("button", { name: "Connect", exact: true }).waitFor()
	held = Promise.withResolvers()
	release = Promise.withResolvers()
	// Cancelling a delayed access check must not open a late connection.
	delayAccess = true
	await page.getByRole("button", { name: "Connect", exact: true }).click()
	await held.promise
	await options("Disconnect")
	release.resolve()
	await status.filter({ hasText: /^Disconnected$/ }).waitFor()
	assert.equal(connections, 1)
	await page.getByRole("button", { name: "Connect", exact: true }).click()
	await status.filter({ hasText: /^Connected$/ }).waitFor()
	assert.equal(connections, 2)
	// Remote closure is recoverable and removes the old input/display handlers.
	socket.send(instruction("disconnect"))
	await status.filter({ hasText: /^Disconnected$/ }).waitFor()
	assert.equal(await surface.locator("canvas").count(), 0)
	await page.getByRole("button", { name: "Connect", exact: true }).click()
	await status.filter({ hasText: /^Connected$/ }).waitFor()
	await page.evaluate(() => {
		Element.prototype.requestFullscreen = () => Promise.reject(Error("unsupported"))
	})
	await options("Fullscreen")
	await page.getByRole("alert").filter({ hasText: "Fullscreen is unavailable" }).first().waitFor()
	// Active account changes end control and clear clipboard content.
	await options("Clipboard")
	await clipboard.fill("Private draft")
	profile = "user-2"
	await page.evaluate(() => window.dispatchEvent(new Event("focus")))
	await status.filter({ hasText: /^Disconnected$/ }).waitFor()
	assert.equal(await page.locator('[aria-label="Clipboard text"]').inputValue(), "")
	assert.equal(await surface.locator("canvas").count(), 0)
	profile = "user-1"
	await page.reload()
	await page.getByRole("button", { name: "Connect", exact: true }).click()
	await status.filter({ hasText: /^Connected$/ }).waitFor()
	const closesBefore = closeCount
	await page.goto(`http://127.0.0.1:${port}/chat`)
	assert.ok(closeCount > closesBefore, "Route exit closes the owned desktop socket")
	assert.deepEqual(errors, [])
	console.log(
		"PASS: native real Guacamole display pixels and scale, mouse/touch/keyboard, bidirectional Unicode clipboard with draft retention, fullscreen/errors, access denial/retry, cancelled access/profile races, reconnect and route cleanup at phone/desktop sizes.",
	)
} finally {
	await fixture.close()
}
